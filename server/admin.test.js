import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from './app.js'
import { applyRestore, listBackups, noteRestore, runBackup, tickBackup } from './backup.js'
import { decrypt, encrypt } from './crypt.js'
import { getSetting, setSetting } from './db.js'
import { save } from './settings.js'
import { person, startServer, startSmtp, tempDir, token } from './testing.js'

const chef = person('chef', 'Chef')
const tokenOf = (link) => link.split('#')[1]
const invite = async (s, id, role = 'member') => (await s.call('POST', '/api/admin/invitations', chef, { email: `${id}@example.test`, role }))[1]
const join2 = async (s, id, role) => s.call('POST', '/api/invitations/accept', person(id), { token: tokenOf((await invite(s, id, role)).link) })

test('Rechte: jede Verwaltungsadresse verlangt Anmeldung und Administrator', async (t) => {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  assert.equal((await join2(s, 'mia'))[1].role, 'member')
  for (const [method, path] of [
    ['GET', '/api/admin/users'], ['PATCH', '/api/admin/users/mia'], ['POST', '/api/admin/invitations'], ['POST', '/api/admin/invitations/x/resend'],
    ['POST', '/api/admin/invitations/x/confirm'], ['DELETE', '/api/admin/invitations/x'], ['GET', '/api/admin/settings'],
    ['PUT', '/api/admin/settings/access'], ['POST', '/api/admin/mail-test'], ['POST', '/api/admin/backup'], ['GET', '/api/admin/audit'],
    ['GET', '/api/admin/backups'], ['POST', '/api/admin/backups/restore'],
  ]) {
    assert.equal((await s.call(method, path))[0], 401, `${method} ${path} ohne Anmeldung`)
    const [status, body] = await s.call(method, path, person('mia'), { role: 'admin' })
    assert.deepEqual([status, body.code], [403, 'not_admin'], `${method} ${path} als Mitglied`)
  }
  assert.equal((await s.call('GET', '/api/me', person('mia')))[1].role, 'member')
})

test('Erster Admin kommt aus der Umgebung, danach zählt die Oberfläche; der letzte bleibt', async (t) => {
  const s = await startServer(t)
  assert.equal((await s.call('GET', '/api/me', person('fremd')))[1].code, 'not_invited')
  assert.equal((await s.call('GET', '/api/me', chef))[1].role, 'admin')
  for (const patch of [{ role: 'member' }, { status: 'blocked' }]) assert.equal((await s.call('PATCH', '/api/admin/users/chef', chef, patch))[0], 409)
  assert.equal((await s.call('PATCH', '/api/admin/users/chef', chef, { role: 'kaiser' }))[0], 400)
  await join2(s, 'anna', 'admin')
  assert.equal((await s.call('PATCH', '/api/admin/users/chef', person('anna'), { role: 'member' }))[0], 200)
  // steht weiter in NEXORA_ADMIN_IDS, wird aber nicht heimlich wieder Admin
  assert.equal((await s.call('GET', '/api/me', chef))[1].role, 'member')
  assert.equal((await s.call('PATCH', '/api/admin/users/anna', person('anna'), { status: 'blocked' }))[0], 409)
})

test('Sperren gilt sofort, auch mit gültigem Token, und eine Einladung hebt sie nicht auf', async (t) => {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await join2(s, 'mia')
  const open = await invite(s, 'alias')
  assert.equal((await s.call('PATCH', '/api/admin/users/mia', chef, { status: 'blocked' }))[0], 200)
  assert.deepEqual((await s.call('GET', '/api/me', person('mia'))).map((x) => x.code ?? x), [403, 'blocked'])
  assert.equal((await s.call('POST', '/api/invitations/accept', person('mia'), { token: tokenOf(open.link) }))[1].code, 'blocked')
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  assert.equal((await s.call('GET', '/api/me', person('mia')))[1].code, 'blocked') // auch bei offenem Zugang
  await s.call('PATCH', '/api/admin/users/mia', chef, { status: 'active' })
  assert.equal((await s.call('GET', '/api/me', person('mia')))[0], 200)
})

test('Einladung: einmal gültig, nur als Hash gespeichert, abgelaufen und zurückgezogen gesperrt', async (t) => {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  const first = await invite(s, 'mia')
  assert.match(first.link, /^https:\/\/nexora\.example\.test\/einladung#[\w-]{43}$/)
  assert.deepEqual([first.mailed, first.mailError], [false, null]) // ohne SMTP bleibt der Link zum Kopieren
  const dump = JSON.stringify([s.db.prepare('SELECT * FROM invitations').all(), s.db.prepare('SELECT * FROM audit').all(), (await s.call('GET', '/api/admin/users', chef))[1]])
  assert.ok(!dump.includes(tokenOf(first.link)))
  assert.deepEqual((await s.call('POST', '/api/invitations/preview', null, { token: tokenOf(first.link) }))[1].invitedBy, 'Chef')
  assert.equal((await s.call('POST', '/api/admin/invitations', chef, { email: 'MIA@example.test', role: 'member' }))[0], 409)
  assert.ok((await s.call('POST', '/api/admin/invitations', chef, { email: 'a@b.de\r\nBcc: x@y.de', role: 'member' }))[1].fields.email)

  const [, second] = await s.call('POST', `/api/admin/invitations/${first.invitation.id}/resend`, chef)
  const accept = (id, link) => s.call('POST', '/api/invitations/accept', person(id), { token: tokenOf(link) })
  assert.equal((await accept('mia', first.link))[0], 410) // erneut gesendet: alter Link ungültig
  assert.equal((await s.call('POST', '/api/invitations/accept', null, { token: tokenOf(second.link) }))[0], 401)
  assert.equal((await accept('mia', second.link))[1].status, 'active')
  assert.equal((await accept('tom', second.link))[0], 410) // schon benutzt
  assert.equal((await s.call('POST', '/api/admin/invitations', chef, { email: 'mia@example.test', role: 'member' }))[0], 409) // hat ein Konto

  const late = await invite(s, 'tom')
  s.db.prepare('UPDATE invitations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), late.invitation.id)
  assert.equal((await accept('tom', late.link))[0], 410)
  assert.equal((await s.call('GET', '/api/admin/users', chef))[1].invitations[0].status, 'expired')
  assert.equal((await s.call('DELETE', `/api/admin/invitations/${late.invitation.id}`, chef))[0], 200)
  assert.equal((await s.call('DELETE', `/api/admin/invitations/${late.invitation.id}`, chef))[0], 404)

  // Die eingestellte Gültigkeit wird wirklich benutzt
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'invited', inviteDays: 2 })
  const days = (new Date((await invite(s, 'kurz')).invitation.expiresAt) - Date.now()) / 864e5
  assert.ok(days > 1.99 && days < 2.01)
})

test('Einladung mit anderem Konto wartet auf Bestätigung; aktive Konten ändern nichts', async (t) => {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  const a = await invite(s, 'eingeladen', 'admin')
  const accept = (id, link) => s.call('POST', '/api/invitations/accept', person(id), { token: tokenOf(link) })
  assert.deepEqual((({ role, status }) => [role, status])((await accept('anders', a.link))[1]), ['member', 'pending'])
  assert.equal((await s.call('GET', '/api/me', person('anders')))[1].code, 'pending')
  const [, list] = await s.call('GET', '/api/admin/users', chef)
  assert.deepEqual([list.users.map((u) => u.id), list.invitations[0].accountEmail], [['chef'], 'anders@example.test'])
  assert.equal((await s.call('PATCH', '/api/admin/users/anders', chef, { role: 'admin' }))[0], 409)
  assert.equal((await s.call('POST', `/api/admin/invitations/${a.invitation.id}/confirm`, chef))[0], 200)
  assert.equal((await s.call('GET', '/api/me', person('anders')))[1].role, 'admin')

  // Ablehnen entfernt das wartende Konto
  const b = await invite(s, 'zweite')
  await accept('gast', b.link)
  await s.call('DELETE', `/api/admin/invitations/${b.invitation.id}`, chef)
  assert.equal((await s.call('GET', '/api/me', person('gast')))[1].code, 'not_invited')

  // Ein aktives Mitglied kann mit einer fremden Admin-Einladung nicht aufsteigen und verbraucht sie nicht
  await join2(s, 'mia')
  const c = await invite(s, 'neuer-admin', 'admin')
  assert.equal((await accept('mia', c.link))[1].role, 'member')
  assert.equal((await accept('neuer-admin', c.link))[1].role, 'admin')

  // Nur der Anmeldename zählt, nicht das Feld email
  const d = await invite(s, 'ziel')
  const fake = token({ oid: 'betrug', preferred_username: 'betrug@example.test', email: 'ziel@example.test' })
  assert.equal((await s.call('POST', '/api/invitations/accept', fake, { token: tokenOf(d.link) }))[1].status, 'pending')
})

test('Einladung braucht die Adresse des Servers und legt ohne sie nichts an', async (t) => {
  const s = await startServer(t, { publicUrl: undefined })
  await s.call('GET', '/api/me', chef)
  const [status, body] = await s.call('POST', '/api/admin/invitations', chef, { email: 'mia@example.test', role: 'member' })
  assert.deepEqual([status, /NEXORA_PUBLIC_URL/.test(body.error)], [409, true])
  assert.equal((await s.call('GET', '/api/admin/users', chef))[1].invitations.length, 0)
})

test('SMTP: speichern, Passwort geheim, senden, Fehler zeigen', async (t) => {
  const s = await startServer(t)
  const smtp = await startSmtp(t)
  await s.call('GET', '/api/me', chef)
  const put = (v) => s.call('PUT', '/api/admin/settings/smtp', chef, v)
  const base = { host: 'mail.example.test', port: 587, security: 'starttls', user: 'nexora', from: 'nexora@example.test' }
  assert.ok((await put(base))[1].fields.password)
  assert.ok((await put({ ...base, security: 'none', password: 'x' }))[1].fields.security) // nie im Klartext anmelden
  assert.ok((await put({ ...base, host: 'https://mail', password: 'x' }))[1].fields.host)
  const [ok, saved] = await put({ ...base, password: 'sehr-geheim' })
  assert.deepEqual([ok, saved.smtp.hasPassword, saved.smtp.host], [200, true, base.host])
  assert.equal((await put({ ...base, from: 'neu@example.test' }))[0], 200) // Passwort leer: bleibt
  assert.ok((await put({ ...base, host: 'fremd.example.test' }))[1].fields.password) // neuer Server: neu eingeben
  const everything = JSON.stringify([saved, s.db.prepare('SELECT * FROM settings').all(), s.db.prepare('SELECT * FROM audit').all()])
  assert.ok(!everything.includes('sehr-geheim'))

  // Ohne Anmeldung: das alte Passwort verschwindet, gesendet wird mit dem gespeicherten Stand
  const open = { host: '127.0.0.1', port: smtp.port, security: 'none', user: '', from: 'nexora@example.test' }
  assert.equal((await put(open))[1].smtp.hasPassword, false)
  assert.equal((await s.call('POST', '/api/admin/mail-test', chef, { to: 'chef@example.test' }))[0], 200)
  const sent = await invite(s, 'mia')
  assert.deepEqual([sent.mailed, sent.mailError, !!sent.invitation.sentAt], [true, null, true])
  assert.equal(smtp.mails.length, 2)
  assert.match(smtp.mails[0], /Subject: Testmail von Nexora/)
  assert.ok(smtp.mails[1].replace(/=\n/g, '').replace(/=3D/g, '=').includes(tokenOf(sent.link)))

  const refused = await invite(s, 'abgelehnt')
  assert.deepEqual([refused.mailed, !!refused.mailError, refused.invitation.sentAt, !!refused.link], [false, true, null, true])
  assert.ok((await s.call('GET', '/api/admin/users', chef))[1].invitations.find((i) => i.email.startsWith('abgelehnt')).sendError)

  // STARTTLS ist Pflicht: bietet der Server es nicht an, geht nichts unverschlüsselt raus
  await put({ ...open, security: 'starttls' })
  assert.equal((await s.call('POST', '/api/admin/mail-test', chef, { to: 'chef@example.test' }))[0], 502)
  assert.equal(smtp.mails.length, 2)
})

test('SMTP-Passwort: ohne oder mit anderem NEXORA_SECRET_KEY', async (t) => {
  const s = await startServer(t, { secretKey: undefined })
  await s.call('GET', '/api/me', chef)
  const smtp = { host: 'mail.example.test', port: 587, security: 'starttls', user: 'nexora', from: 'nexora@example.test', password: 'x' }
  assert.match((await s.call('PUT', '/api/admin/settings/smtp', chef, smtp))[1].fields.password, /NEXORA_SECRET_KEY/)
  save(s.db, 'smtp', smtp, 'ein-anderer-schluessel-mit-ueber-32-zeichen')
  assert.match((await s.call('POST', '/api/admin/mail-test', chef, { to: 'chef@example.test' }))[1].error, /lässt sich nicht lesen/)
  const value = encrypt('a', 'smtp.password', 'Grüße')
  assert.equal(decrypt('a', 'smtp.password', value), 'Grüße')
  assert.throws(() => decrypt('b', 'smtp.password', value))
  assert.throws(() => decrypt('a', 'anderer.name', value))
})

test('Einstellungen überleben den Neustart und werden benutzt', async (t) => {
  const dataDir = tempDir()
  const first = await startServer(t, { dataDir })
  await first.call('GET', '/api/me', chef)
  assert.equal((await first.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 3 }))[0], 200)
  assert.equal((await first.call('PUT', '/api/admin/settings/backup', chef, { enabled: false, time: '23:15', keep: 5 }))[0], 200)
  assert.deepEqual(Object.keys((await first.call('PUT', '/api/admin/settings/backup', chef, { enabled: 1, time: '25:00', keep: 0 }))[1].fields), ['enabled', 'time', 'keep'])
  assert.equal((await first.call('PUT', '/api/admin/settings/constructor', chef, {}))[0], 404)
  await first.close()
  const second = await startServer(t, { dataDir })
  const [, s] = await second.call('GET', '/api/admin/settings', chef)
  assert.deepEqual([s.access, s.backup], [{ mode: 'entra', inviteDays: 3 }, { enabled: false, time: '23:15', keep: 5 }])
  assert.equal((await second.call('GET', '/api/me', person('neu')))[1].role, 'member') // Zugang "entra" wirkt
})

test('Sicherung: Uhrzeit, Aufbewahrung, Nachholen, Fehler', async (t) => {
  const dir = tempDir()
  const db = openDb(dir)
  t.after(() => db.close())
  const at = (day, h, m = 0) => new Date(2026, 10, day, h, m)
  save(db, 'backup', { enabled: true, time: '03:30', keep: 2 })
  writeFileSync(join(dir, 'egal.txt'), '')
  assert.equal(tickBackup(db, dir, at(1, 3, 29)), null)
  assert.equal(tickBackup(db, dir, at(1, 3, 30)).file, 'nexora-20261101-033000.db')
  assert.equal(tickBackup(db, dir, at(1, 18)), null) // heute schon gelaufen
  writeFileSync(join(dir, 'backups', 'vor-migration-0-x.db'), 'bleibt')
  assert.ok(tickBackup(db, dir, at(2, 9)).ok) // Server war aus: nachgeholt
  assert.ok(runBackup(db, dir, { now: at(3, 1) }).ok) // von Hand
  assert.deepEqual(listBackups(dir), ['nexora-20261103-010000.db', 'nexora-20261102-090000.db'])
  assert.ok(tickBackup(db, dir, at(3, 4)).ok) // der Handlauf ersetzt den automatischen nicht
  assert.ok(existsSync(join(dir, 'backups', 'vor-migration-0-x.db')))
  assert.ok(!readdirSync(join(dir, 'backups')).includes('in-arbeit.tmp'))
  const copy = new DatabaseSync(join(dir, 'backups', listBackups(dir)[0]), { readOnly: true })
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(getSetting(copy, 'backup').keep, 2)
  copy.close()

  save(db, 'backup', { enabled: false, time: '03:30', keep: 2 })
  assert.equal(tickBackup(db, dir, at(4, 12)), null)
  save(db, 'backup', { enabled: true, time: '03:30', keep: 2 })
  // Nach einem Fehler erst eine Stunde später wieder
  setSetting(db, 'backup.last', { at: at(5, 4).toISOString(), ok: false, error: 'x' })
  assert.equal(tickBackup(db, dir, at(5, 4, 30)), null)
  assert.ok(tickBackup(db, dir, at(5, 5)).ok)
  // Ein Fehler wird gemeldet und gemerkt statt verschluckt
  const blocked = join(dir, 'egal.txt')
  assert.equal(runBackup(db, blocked, { now: at(6, 4) }).ok, false)
  assert.equal(getSetting(db, 'backup.last').ok, false)
})

test('Sicherung zurückspielen: vorher sichern, beim Neustart tauschen, Dateien zurückholen, nie zweimal', async (t) => {
  const dir = tempDir()
  let restarts = 0
  const s = await startServer(t, { dataDir: dir, restart: () => restarts++ })
  await s.call('GET', '/api/me', chef)
  save(s.db, 'backup', { enabled: false, time: '03:30', keep: 7 })
  const blob = join(dir, 'files', 'ab', 'abcdef')
  mkdirSync(join(dir, 'files', 'ab'), { recursive: true })
  writeFileSync(blob, 'Bild')
  assert.equal((await s.call('POST', '/api/admin/backup', chef))[0], 200)
  const [file] = listBackups(dir)
  save(s.db, 'backup', { enabled: false, time: '03:30', keep: 9 }) // danach geändert
  rmSync(blob) // inzwischen aufgeräumt
  writeFileSync(join(dir, 'backups', 'vor-migration-8-20200101-030000-5.db'), '')
  writeFileSync(join(dir, 'backups', 'fremd.db'), '')

  const [, list] = await s.call('GET', '/api/admin/backups', chef)
  assert.deepEqual(list.backups.map((b) => [b.file, b.kind]), [[file, 'sicherung'], ['vor-migration-8-20200101-030000-5.db', 'vor-update']])
  assert.equal(list.restored, null)
  assert.equal((await s.call('POST', '/api/admin/backups/restore', chef, { file: '../nexora-server.db' }))[0], 404)
  assert.equal((await s.call('POST', '/api/admin/backups/restore', chef, { file: 'fremd.db' }))[0], 404)
  assert.ok(!existsSync(join(dir, 'zurueckspielen.json')))
  const [status, done] = await s.call('POST', '/api/admin/backups/restore', chef, { file })
  assert.equal(status, 200)
  assert.match(done.safety, /^vor-zurueckspielen-\d{8}-\d{6}\.db$/)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(restarts, 1)
  assert.equal((await s.call('GET', '/api/admin/backups', chef))[1].backups[0].kind, 'vor-zurueckspielen')
  await s.close()

  // Neustart: getauscht, Datei zurück, im Protokoll
  const job = applyRestore(dir)
  assert.equal(job.ok, true)
  const db = openDb(dir)
  t.after(() => db.close())
  noteRestore(db, job)
  assert.equal(getSetting(db, 'backup').keep, 7)
  assert.equal(readFileSync(blob, 'utf8'), 'Bild')
  assert.deepEqual({ ok: getSetting(db, 'backup.restored').ok, file: getSetting(db, 'backup.restored').file }, { ok: true, file })
  assert.deepEqual({ ...db.prepare('SELECT actor, action, target FROM audit ORDER BY rowid DESC LIMIT 1').get() }, { actor: 'Chef', action: 'backup.restore', target: file })
  // Der Stand davor ist gesichert
  const before = new DatabaseSync(join(dir, 'backups', done.safety), { readOnly: true })
  assert.equal(getSetting(before, 'backup').keep, 9)
  before.close()
  assert.equal(applyRestore(dir), null) // nur einmal

  // Fehlt die Sicherung inzwischen: Stand bleibt, Merker ist weg, Fehler wird gemeldet
  writeFileSync(join(dir, 'zurueckspielen.json'), JSON.stringify({ file: 'nexora-20000101-000000.db' }))
  const failed = applyRestore(dir)
  assert.deepEqual([failed.ok, existsSync(join(dir, 'zurueckspielen.json'))], [false, false])
  noteRestore(db, failed)
  assert.equal(getSetting(db, 'backup').keep, 7)
  assert.match(getSetting(db, 'backup.restored').error, /gibt es nicht mehr/)
})

test('Migration vom Stand 0.18.0: Personen bleiben aktiv, vorher Sicherung, neuere Datenbank wird abgelehnt', (t) => {
  const dir = tempDir()
  const file = join(dir, 'nexora-server.db')
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, groups TEXT NOT NULL DEFAULT '[]', first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
    INSERT INTO users VALUES ('alt', 'Alte Person', 'alt@example.test', '["IT"]', '2026-10-29', '2026-10-30')`)
  old.close()
  let db = openDb(dir)
  assert.deepEqual({ ...db.prepare('SELECT name, role, status FROM users').get() }, { name: 'Alte Person', role: 'member', status: 'active' })
  db.close()
  const saved = readdirSync(join(dir, 'backups'))
  assert.equal(saved.length, 1)
  assert.match(saved[0], /^vor-migration-0-/)
  assert.ok(readFileSync(join(dir, 'backups', saved[0])).length > 0)
  db = openDb(dir) // zweiter Start: nichts mehr zu tun
  assert.equal(readdirSync(join(dir, 'backups')).length, 1)
  db.exec('PRAGMA user_version = 99')
  db.close()
  assert.throws(() => openDb(dir), /neueren Nexora-Version/)
})

test('Protokoll: Filter, Suche mit Sonderzeichen, Blättern', async (t) => {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await invite(s, 'mia_1')
  const add = s.db.prepare("INSERT INTO audit (at, actor, action, target) VALUES ('2026-01-01', 'x', 'backup.run', ?)")
  for (let i = 0; i < 60; i++) add.run(`Datei ${i}`)
  const get = async (q) => (await s.call('GET', `/api/admin/audit?${q}`, chef))[1]
  const page = await get('area=backup')
  assert.deepEqual([page.entries.length, page.more], [50, true])
  assert.deepEqual((({ entries, more }) => [entries.length, more])(await get(`area=backup&before=${page.entries.at(-1).id}`)), [10, false])
  assert.deepEqual((await get('q=mia_1')).entries.map((e) => e.action), ['invite.create'])
  assert.equal((await get('q=%25')).entries.length, 0) // % ist ein Zeichen, kein Platzhalter
  assert.equal((await get('area=erfunden')).entries.length, 50)
})
