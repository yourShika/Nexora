import { test } from 'node:test'
import assert from 'node:assert/strict'
import { audit, setSetting } from './db.js'
import { checked, describe } from './errorinfo.js'
import { cleanLogs, listErrors, MAX_EXPORT, noteError, startCleaning } from './logs.js'
import { overview } from './overview.js'
import { person, startServer } from './testing.js'

const SECRET = 'Geheim'
const caught = (fn) => {
  try {
    fn()
  } catch (e) {
    return e
  }
}

async function setup(t) {
  const s = await startServer(t, { version: '0.64.0' })
  const [chef, anna] = [person('chef'), person('anna')]
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  await s.call('GET', '/api/me', anna)
  const logs = (patch, extra) => s.call('PUT', '/api/admin/settings/logs', chef, { auditDays: 0, errorDays: 30, appErrors: false, ...patch, ...extra })
  return { ...s, chef, anna, logs }
}
const old = (db, days, detail) => db.prepare("INSERT INTO audit (at, actor, action, target, detail) VALUES (?, 'Anna', 'user.role', 'Ben', ?)").run(new Date(Date.now() - days * 24 * 3600e3).toISOString(), detail)

test('Aus Fehlern bleibt nur Technisches: keine Titel, Namen, Pfade, Adressen oder Tokens', () => {
  const custom = new Error(`Seite ${SECRET} von ${SECRET} fehlt\n    at ${SECRET}.js:1:2`)
  const errors = [
    custom,
    Object.assign(new Error(`open C:\\Users\\${SECRET} Ordner\\x.md`), { code: 'ENOENT' }),
    Object.assign(new Error('x'), { name: `${SECRET} ist kein Name`, code: `${SECRET}@example.test` }),
    caught(() => JSON.parse(`${SECRET} Notiz`)),
    caught(() => JSON.parse(`{"a": "${SECRET}" ${SECRET}}`)),
    new RangeError(`Invalid content for node doc: <paragraph("${SECRET}")>`),
    new TypeError(`Failed to fetch https://example.test/${SECRET}`),
    caught(() => new RegExp(`(${SECRET}`)),
    caught(() => ({})[SECRET].x),
    `error returned from database: (code: 5) ${SECRET}`,
    `${SECRET}.md konnte nicht gelesen werden`,
    { message: SECRET }, null, undefined, 42,
  ]
  for (const e of errors) assert.ok(!JSON.stringify(describe(e)).includes(SECRET), JSON.stringify(describe(e)))
  assert.match(describe(custom).place, /^logs\.test\.js:\d+:\d+/)
  assert.equal(describe(errors[1]).code, 'ENOENT')
  assert.equal(describe(errors[9]).code, 'SQLITE_5')
  assert.equal(describe({ name: 'TypeError', message: 'x', stack: 'TypeError: x\n    at f (http://tauri.localhost/assets/index-a_1.js:1:20)\n    at http://localhost:1420/src/App.jsx?t=17:2:3' }).place, 'index-a_1.js:1:20 App.jsx:2:3')
  const engine = describe(caught(() => null.x))
  assert.equal(engine.kind, 'TypeError')
  assert.equal(engine.message, 'Cannot read properties of null (reading')
})

test('Angaben von außen werden genauso streng geprüft', () => {
  const good = { area: 'team', kind: 'TypeError', code: '', message: 'x is not a function', place: 'index-ab_1.js:1:200 team.rs:12', version: '0.64.0' }
  assert.deepEqual(checked(good), good)
  assert.deepEqual(checked({ ...good, kind: 'Error', message: SECRET, code: 'a b', place: `${SECRET} C:\\${SECRET}.js:1:1 a.js:1:1`, version: SECRET, user: SECRET }),
    { area: 'team', kind: 'Error', code: '', message: '', place: 'a.js:1:1', version: '' })
  for (const bad of [null, 'x', {}, { ...good, area: SECRET }, { ...good, kind: `${SECRET} x` }, { ...good, kind: 5 }]) assert.equal(checked(bad), null)
})

test('Fehler der Apps: erst nach dem Einschalten, ohne Person, gleiche zusammengefasst, nur Admins sehen sie', async (t) => {
  const { call, chef, anna, db, logs } = await setup(t)
  const entry = { area: 'team', kind: 'TypeError', message: 'x is not a function', place: 'index.js:1:2', version: '0.64.0' }
  const send = (errors) => call('POST', '/api/errors', anna, { errors })
  assert.deepEqual((await call('GET', '/api/errors', anna))[1], { enabled: false })
  assert.deepEqual((await send([entry]))[1], { enabled: false })
  assert.equal(listErrors(db).length, 0)
  assert.equal((await call('GET', '/api/errors'))[0], 401)

  assert.equal((await logs({ appErrors: true }))[0], 200)
  const [, state] = await call('GET', '/api/errors', anna)
  assert.ok(state.enabled && Math.abs(Date.parse(state.since) - Date.now()) < 5000)
  await logs({ appErrors: true, errorDays: 31 })
  assert.equal((await call('GET', '/api/errors', anna))[1].since, state.since) // bleibt, solange es an ist
  await send([entry, entry, { ...entry, area: 'unbekannt' }])
  assert.equal((await send(Array(51).fill(entry)))[0], 400)
  assert.equal((await call('GET', '/api/admin/errors', anna))[0], 403)
  assert.equal((await call('DELETE', '/api/admin/errors', anna))[0], 403)
  const [, { errors }] = await call('GET', '/api/admin/errors', chef)
  assert.deepEqual(errors.map((e) => [e.source, e.count, e.kind]), [['app', 2, 'TypeError']])
  assert.ok(!db.prepare("SELECT name FROM pragma_table_info('errors')").all().some((c) => /user|device|name|ip/.test(c.name)))
  assert.ok(overview(db, { version: '0.64.0', dataDir: '.', publicUrl: 'x' }).hints.some((h) => h.text === 'Ein Fehler in den Apps in den letzten 24 Stunden.'))
  assert.equal((await call('DELETE', '/api/admin/errors', chef))[0], 200)
  assert.equal(listErrors(db).length, 0)
  assert.equal(db.prepare("SELECT detail FROM audit WHERE action = 'errors.clear'").get().detail, '1 verschiedene Fehler gelöscht')
})

test('Serverfehler: ein 500 steht in der Liste, die Anfrage nicht; die Liste ist begrenzt, Speichern scheitert nie laut', async (t) => {
  const { call, anna, db } = await setup(t)
  db.exec('ALTER TABLE notebooks RENAME TO weg')
  const [status, body] = await call('GET', `/api/notebooks?x=${SECRET}`, anna)
  db.exec('ALTER TABLE weg RENAME TO notebooks')
  assert.equal(status, 500)
  assert.ok(!JSON.stringify(body).includes('weg') && !body.error.includes('notebooks'))
  const [e, ...more] = listErrors(db)
  assert.deepEqual([more.length, e.source, e.area, e.code, e.message, e.version], [0, 'server', 'api', 'ERR_SQLITE_ERROR', '', '0.64.0'])
  assert.match(e.place, /^\w+\.js:\d+:\d+/)
  for (let i = 0; i < 520; i++) noteError(db, 'api', Object.assign(new Error('x'), { code: `C${i}` }))
  assert.equal(listErrors(db).length, 500)
  assert.ok(!JSON.stringify(listErrors(db)).includes(SECRET))
  assert.doesNotThrow(() => noteError({ prepare: () => { throw new Error('Datenbank weg') } }, 'api', new Error('x')))
})

test('Aufbewahrung: Standard löscht nichts, sonst erst nach Bestätigung der genauen Zahl', async (t) => {
  const { db, logs } = await setup(t)
  for (const days of [5000, 400, 100]) old(db, days, `alt ${days}`)
  const kept = () => db.prepare("SELECT detail FROM audit WHERE detail LIKE 'alt %' ORDER BY at").all().map((r) => r.detail)
  cleanLogs(db)
  assert.equal(kept().length, 3)
  for (const bad of [{ auditDays: 5 }, { auditDays: -1 }, { auditDays: null }, { errorDays: 0 }, { errorDays: 9999 }, { appErrors: 'ja' }]) assert.equal((await logs(bad))[0], 400, JSON.stringify(bad))

  const [status, body] = await logs({ auditDays: 365 })
  assert.deepEqual([status, body.code, body.count], [409, 'confirm_delete', 2])
  assert.equal((await logs({ auditDays: 365 }, { confirmed: 1 }))[0], 409)
  assert.equal(kept().length, 3)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'logs'").get().n, 0) // nichts gespeichert
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'settings.logs'").get().n, 0)

  const [ok, saved] = await logs({ auditDays: 365 }, { confirmed: 2 })
  assert.deepEqual([ok, saved.logs], [200, { auditDays: 365, errorDays: 30, appErrors: false }])
  assert.deepEqual(kept(), ['alt 100'])
  assert.equal(db.prepare("SELECT actor, detail FROM audit WHERE action = 'audit.cleanup'").get().detail, '2 Einträge gelöscht, die älter als 365 Tage waren')
  // Danach von selbst, aber nur, was neu zu alt ist
  old(db, 366, 'alt später')
  cleanLogs(db)
  assert.deepEqual(kept(), ['alt 100'])
})

test('Nach einem Neustart gelten dieselben Einstellungen, und es wird danach aufgeräumt', async (t) => {
  const { db, dataDir, call, anna, logs, close } = await setup(t)
  await logs({ auditDays: 60, errorDays: 5, appErrors: true })
  const [, { since }] = await call('GET', '/api/errors', anna)
  old(db, 61, 'alt 61')
  old(db, 59, 'alt 59')
  await close()
  const again = await startServer(t, { dataDir })
  const [, saved] = await again.call('GET', '/api/admin/settings', person('chef'))
  assert.deepEqual(saved.logs, { auditDays: 60, errorDays: 5, appErrors: true })
  assert.deepEqual((await again.call('GET', '/api/errors', anna))[1], { enabled: true, since })
  startCleaning(again.db)() // räumt beim Start einmal auf
  assert.deepEqual(again.db.prepare("SELECT detail FROM audit WHERE detail LIKE 'alt %'").all().map((r) => r.detail), ['alt 59'])
})

test('Alte Fehler verschwinden nach der eingestellten Dauer', async (t) => {
  const { db } = await setup(t)
  const at = (days) => new Date(Date.now() - days * 24 * 3600e3)
  noteError(db, 'api', Object.assign(new Error('x'), { code: 'ALT' }), '', at(31))
  noteError(db, 'api', Object.assign(new Error('x'), { code: 'NEU' }), '', at(29))
  cleanLogs(db)
  assert.deepEqual(listErrors(db).map((e) => e.code), ['NEU'])
  setSetting(db, 'logs', { errorDays: 7 })
  cleanLogs(db)
  assert.equal(listErrors(db).length, 0)
})

test('Protokoll: Zeitraum, CSV ohne Formeln und nur für Admins; der Export selbst wird festgehalten', async (t) => {
  const { call, chef, anna, db } = await setup(t)
  db.exec('DELETE FROM audit')
  old(db, 10, 'zehn')
  old(db, 2, 'zwei')
  audit(db, { id: 'x', name: '=HYPERLINK("x")' }, 'user.role', ' +1;"', '@SUM(A1)\nzweite Zeile')
  const day = (n) => new Date(Date.now() - n * 24 * 3600e3).toISOString()
  const details = async (query) => (await call('GET', `/api/admin/audit?${query}`, chef))[1].entries.map((e) => e.detail)
  assert.deepEqual(await details(`from=${day(5)}&to=${day(1)}`), ['zwei'])
  assert.deepEqual(await details(`to=${day(5)}`), ['zehn'])
  assert.equal((await call('GET', '/api/admin/audit?from=quatsch', chef))[0], 400)
  assert.equal((await call('POST', '/api/admin/audit/export', anna))[0], 403)

  const [, all] = await call('POST', '/api/admin/audit/export', chef)
  assert.deepEqual([all.count, all.more, MAX_EXPORT], [3, false, 50_000])
  assert.ok(all.csv.startsWith('\ufeff"Zeit (UTC)";"Person"'))
  assert.ok(all.csv.includes(`"'=HYPERLINK(""x"")";"user.role";"' +1;""";"'@SUM(A1)\nzweite Zeile"`), all.csv)
  const [, part] = await call('POST', `/api/admin/audit/export?from=${day(5)}&to=${day(1)}`, chef)
  assert.equal(part.count, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'audit.export'").get().n, 2)
})

test('Neue Geräte: ein Eintrag je Anmeldung der Desktop-App, keiner für Browser und tägliche Nutzung', async (t) => {
  const { base, call, anna, db } = await setup(t)
  const app = (id) => fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${anna}`, 'x-nexora-device': id.padEnd(24, 'x'), 'x-nexora-name': 'PC-1', 'x-nexora-version': '0.64.0' } })
  for (const id of ['eins', 'eins', 'zwei', 'eins']) await app(id)
  db.exec("UPDATE devices SET last_seen = '2020-01-01T00:00:00.000Z'")
  await app('eins')
  await call('GET', '/api/me', anna)
  assert.deepEqual(db.prepare("SELECT actor, target, detail FROM audit WHERE action = 'user.signin'").all().map((r) => ({ ...r })),
    Array(2).fill({ actor: 'anna', target: 'anna', detail: 'PC-1 neu angemeldet' }))
})
