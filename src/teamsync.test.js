// Mehrere PCs (echte SQLite-Datenbanken aus den Migrationen der App) gegen den echten Team-Server
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { person, startServer, tempDir } from '../server/testing.js'
import { hasAccount, withIds } from './assigned.js'
import { codeIn, codeOf, createCodeCheck } from './codecheck.js'
import { parseBoxes, parseInk, serializeBoxes } from './free.js'
import { codeBlocks } from './runner.js'
import { createTeamSync, filePaths } from './teamsync.js'
import { codec, texts } from './testing.js'

const MIGRATIONS = new URL('../src-tauri/migrations/', import.meta.url)
const NB = 'nb-team'
const FREE = '<!-- nexora:canvas -->\n'
const BIG = `${'x'.repeat(400_000)}\n\n` // zu groß für einen gemeinsamen Text: wird nacheinander bearbeitet
const sha = (data) => createHash('sha256').update(data).digest('hex')

// Wie @tauri-apps/plugin-sql: $1, $2, … und rowsAffected
function openLocal(file) {
  const db = new DatabaseSync(file ?? ':memory:', { enableForeignKeyConstraints: true })
  const run = (text, args, fn) => {
    const used = new Set([...text.matchAll(/\$(\d+)/g)].map((m) => m[1]))
    assert.equal(Math.max(0, ...used), args.length, `Parameter passen nicht: ${text}`)
    return fn(db.prepare(text), Object.fromEntries(args.map((v, i) => [`$${i + 1}`, v]).filter(([k]) => used.has(k.slice(1)))))
  }
  return {
    db,
    select: async (text, args = []) => run(text, args, (s, a) => s.all(a).map((r) => ({ ...r }))),
    execute: async (text, args = []) => run(text, args, (s, a) => ({ rowsAffected: Number(s.run(a).changes) })),
  }
}

function migrate(db) {
  for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))
  db.exec("DELETE FROM nodes WHERE kind = 'page'; DELETE FROM nodes WHERE kind = 'section'; DELETE FROM nodes")
}

async function setup(t, cfg) {
  const s = await startServer(t, cfg)
  const chef = person('chef', 'Chef')
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })

  // Ein PC mit eigener Datenbank und eigenem Datenordner
  const pc = async (who, name, { file } = {}) => {
    const c = { who, name, server: s, offline: false, lose: false, requests: [], dir: tempDir() }
    c.token = person(who, name)
    await s.call('GET', '/api/me', c.token)
    c.sql = openLocal(file)
    if (!file || !c.sql.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'nodes'").get()) migrate(c.sql.db)
    t.after(() => c.sql.db.close())
    const request = async (method, path, init) => {
      if (c.offline) throw Object.assign(new Error('Server nicht erreichbar'), { offline: true })
      c.requests.push(`${method} ${path}`)
      const res = await fetch(c.server.base + path, { method, ...init, headers: { authorization: `Bearer ${c.token}`, ...init.headers } })
      if (!res.ok) {
        const e = await res.json()
        throw Object.assign(new Error(e.error), { status: res.status, code: e.code })
      }
      if (c.lose && method === 'POST' && path.endsWith('/changes')) {
        c.lose = false
        throw Object.assign(new Error('Verbindung abgebrochen'), { offline: true })
      }
      return res
    }
    const local = (path) => join(c.dir, path)
    const stat = (path) => {
      if (!existsSync(local(path))) return null
      const { size, mtimeMs } = statSync(local(path))
      return { hash: sha(readFileSync(local(path))), size, mtime: Math.round(mtimeMs) }
    }
    c.files = {
      stat: async (path) => stat(path),
      upload: async (id, path, base) =>
        (await request('PUT', `/api/notebooks/${id}/files?path=${encodeURIComponent(path)}${base ? `&base=${base}` : ''}`, { body: readFileSync(local(path)) })).json(),
      download: async (id, path, hash, replace) => {
        const res = await request('GET', `/api/notebooks/${id}/files?path=${encodeURIComponent(path)}`, {})
        const data = Buffer.from(await res.arrayBuffer())
        assert.equal(sha(data), hash)
        assert.equal(stat(path)?.hash ?? null, replace)
        c.write(path, data)
        return stat(path)
      },
      copy: async (from, to) => (mkdirSync(dirname(local(to)), { recursive: true }), copyFileSync(local(from), local(to))),
      remove: async (path) => rmSync(local(path), { force: true }),
    }
    c.write = (path, data) => (mkdirSync(dirname(local(path)), { recursive: true }), writeFileSync(local(path), data))
    c.read = (path) => (existsSync(local(path)) ? readFileSync(local(path), 'utf8') : null)
    c.start = () => {
      c.team = createTeamSync({
        quiet: c.quiet ?? 0,
        sql: c.sql, files: c.files, texts,
        api: async (method, path, body) => (await request(method, path, body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(),
      })
    }
    c.start()
    c.sync = async () => {
      const r = await c.team.run()
      assert.deepEqual(r.problems, [])
      assert.deepEqual(c.sql.db.prepare('PRAGMA foreign_key_check').all(), [])
      return r
    }
    c.get = (id) => c.sql.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id)
    c.all = (where = '1') => c.sql.db.prepare(`SELECT * FROM nodes WHERE ${where} ORDER BY sort, id`).all()
    c.set = (id, values) => {
      values = { ...values, updated_at: new Date().toISOString() }
      const keys = Object.keys(values)
      assert.equal(Number(c.sql.db.prepare(`UPDATE nodes SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), id).changes), 1)
    }
    c.add = (id, kind, parent, title, rest = {}) => {
      const row = { id, kind, parent_id: parent, title, ...rest }
      c.sql.db.prepare(`INSERT INTO nodes (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row))
    }
    c.purge = (id) => c.sql.db.prepare('WITH RECURSIVE t(id) AS (SELECT ? UNION ALL SELECT n.id FROM nodes n JOIN t ON n.parent_id = t.id) DELETE FROM nodes WHERE id IN t').run(id)
    c.say = (id, text, kind = 'comment', at = new Date().toISOString()) => c.sql.db.prepare('INSERT INTO activity (node_id, kind, text, created_at) VALUES (?, ?, ?, ?)').run(id, kind, text, at)
    c.talk = (id) => c.sql.db.prepare('SELECT text, author FROM activity WHERE node_id = ? ORDER BY created_at, text').all(id).map((a) => [a.text, a.author])
    c.pending = () => c.team.pending(NB)
    return c
  }

  const anna = await pc('anna', 'Anna')
  anna.add(NB, 'notebook', null, 'Runbooks', { area: null, sort: 3, config: '{"view":"x"}' })
  anna.add('sec', 'section', NB, 'Server', { sort: 1 })
  anna.add('page', 'page', 'sec', 'Neustart', { sort: 1, body: 'Text eins' })
  anna.add('list', 'database', NB, 'LOP', { sort: 2, config: JSON.stringify({ nextNr: 2, fields: [{ id: 'status', name: 'Status', options: [{ id: 'o1', name: 'Offen' }] }] }) })
  anna.add('row', 'row', 'list', 'Punkt 1', { sort: 1, props: '{"nr":1,"status":"o1"}' })
  await anna.team.share(NB)
  await anna.sync()
  const ben = await pc('ben', 'Ben')
  const share = (subject, level) => anna.team.api('PUT', `/api/notebooks/${NB}/shares`, { kind: 'user', subject, level })
  await share('ben', 'edit')
  await ben.sync()
  // Beide PCs und der Server haben denselben Stand, niemand hat noch etwas offen
  const equal = async (...pcs) => {
    const who = pcs.length ? pcs : [anna, ben]
    for (let i = 0; i < 4; i++) for (const c of who) await c.sync()
    const tree = (c) => c.sql.db.prepare(`WITH RECURSIVE t(id, dead) AS (SELECT id, 0 FROM nodes WHERE id = ? UNION ALL SELECT n.id, t.dead OR n.deleted_at IS NOT NULL FROM nodes n JOIN t ON n.parent_id = t.id)
      SELECT n.id, n.parent_id, n.kind, n.title, n.body, n.props, n.config, n.locked FROM t JOIN nodes n ON n.id = t.id WHERE NOT t.dead AND n.id <> ? ORDER BY n.id`).all(NB, NB)
      .map((n) => ({ ...n, props: JSON.parse(n.props ?? '{}'), config: JSON.parse(n.config ?? '{}') }))
    for (const c of who.slice(1)) assert.deepEqual(tree(c), tree(who[0]))
    for (const c of who) assert.equal(await c.pending(), 0, `${c.name} hat noch etwas offen`)
    return tree(who[0])
  }
  return { ...s, server: s, pc, anna, ben, share, equal, chef }
}

test('Teilen: kommt vollständig an; Ort, Reihenfolge und Bereich des Notizbuchs bleiben eigene Sache', async (t) => {
  const { anna, ben, equal } = await setup(t)
  assert.equal((await equal()).length, 4)
  assert.equal(ben.get(NB).title, 'Runbooks')
  assert.equal(ben.get(NB).config, null)
  ben.set(NB, { sort: 77, title: 'Runbooks neu' })
  await equal()
  assert.deepEqual([anna.get(NB).title, anna.get(NB).sort, ben.get(NB).sort], ['Runbooks neu', 3, 77])
  assert.deepEqual((await ben.team.list()).map((n) => [n.level, n.owner, n.is_owner, n.title]), [['edit', 'Anna', 0, 'Runbooks neu']])
  // Ohne Änderung nur eine Statusfrage
  ben.requests.length = 0
  await ben.sync()
  assert.deepEqual(ben.requests, ['POST /api/notebooks/status'])
})

test('Teilen lehnt ab: privater Bereich, verbundene Notizbücher, Papierkorb, Abschnitte', async (t) => {
  const { anna } = await setup(t)
  anna.add('p', 'notebook', null, 'Privat', { area: 'privat' })
  anna.add('o', 'notebook', null, 'OneNote', { config: '{"onenote":{"id":"x"}}' })
  anna.add('v', 'notebook', null, 'Obsidian', { config: '{"obsidian":{"path":"x"}}' })
  anna.add('w', 'notebook', null, 'Weg', { deleted_at: '2026-01-01' })
  await assert.rejects(anna.team.share('p'), /Privat/)
  await assert.rejects(anna.team.share('o'), /OneNote/)
  await assert.rejects(anna.team.share('v'), /Obsidian/)
  await assert.rejects(anna.team.share('w'), /Nur ein Notizbuch/)
  await assert.rejects(anna.team.share('sec'), /Nur ein Notizbuch/)
})

test('Offline: verschiedene Felder werden zusammengeführt, beim selben Feld zählt die letzte Übertragung', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.offline = true
  ben.set('page', { body: 'Text von Ben' })
  ben.set('row', { props: '{"nr":1,"status":"o1","wer":"Ben"}' })
  ben.add('neu', 'page', 'sec', 'Offline angelegt', { body: 'Hallo' })
  await assert.rejects(ben.team.run(), /nicht erreichbar/)
  assert.equal(await ben.pending(), 3)
  anna.set('page', { title: 'Neustart (Anna)' })
  anna.set('row', { title: 'Punkt eins', props: '{"nr":1,"status":"o2"}' })
  await anna.sync()
  ben.start() // Nexora neu gestartet
  ben.offline = false
  await equal()
  assert.deepEqual([anna.get('page').title, anna.get('page').body], ['Neustart (Anna)', 'Text von Ben'])
  assert.deepEqual(JSON.parse(anna.get('row').props), { nr: 1, status: 'o2', wer: 'Ben' })
  assert.equal(ben.get('row').title, 'Punkt eins')
  assert.equal(anna.get('neu').body, 'Hallo')

  ben.set('row', { title: 'B' })
  anna.set('row', { title: 'A' })
  await anna.sync()
  await equal()
  assert.equal(anna.get('row').title, 'B')
})

test('Sehr große Seiten: fremde Fassung bleibt, die eigene kommt als Seite daneben, auch bei Listenpunkten', async (t) => {
  const { anna, ben, equal } = await setup(t)
  for (const id of ['page', 'row']) anna.set(id, { body: `${BIG}${id}` })
  await equal()
  for (const id of ['page', 'row']) {
    anna.set(id, { body: `${BIG}${id} von Anna` })
    ben.set(id, { body: `${BIG}${id} von Ben` })
  }
  await anna.sync()
  const { conflicts } = await ben.sync()
  assert.deepEqual(conflicts.map((c) => c.id).sort(), ['page', 'row'])
  await equal()
  assert.equal(ben.get('page').body, `${BIG}page von Anna`)
  const copies = anna.all("title LIKE '%Fassung von Ben%'")
  assert.deepEqual(copies.map((c) => [c.kind, c.parent_id, c.body]).sort(), [['page', NB, `${BIG}row von Ben`], ['page', 'sec', `${BIG}page von Ben`]])
  // Gleicher Text ist kein Konflikt
  anna.set('page', { body: `${BIG}gleich` })
  ben.set('page', { body: `${BIG}gleich` })
  await equal()
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 2)
})

test('Jemand war zwischen Abrufen und Senden schneller: beide Texte bleiben', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set('page', { body: 'Text eins\n\nBen' })
  anna.set('page', { body: 'Anna\n\nText eins' })
  // Anna überträgt genau zwischen Bens Abruf und seinem Senden
  const { stat } = ben.files
  let once = true
  const select = ben.sql.select
  ben.sql.select = async (text, args) => {
    if (once && text.includes('AS dead') && text.includes('LEFT JOIN team_nodes')) {
      once = false
      await anna.sync()
    }
    return select(text, args)
  }
  assert.equal((await ben.sync()).again, true)
  ben.sql.select = select
  ben.files.stat = stat
  await equal()
  assert.equal(anna.get('page').body, 'Anna\n\nText eins\n\nBen')
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
})

test('Nur der Titel gesendet, während jemand anderes den Text ändert: dessen Text wird nicht überschrieben', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set('page', { title: 'Nur Titel' })
  anna.set('page', { body: 'Text eins\n\nNeu von Anna' })
  const select = ben.sql.select
  let once = true
  ben.sql.select = async (text, args) => {
    if (once && text.includes('LEFT JOIN team_nodes')) {
      once = false
      await anna.sync()
    }
    return select(text, args)
  }
  await ben.sync()
  ben.sql.select = select
  ben.set('page', { body: 'Ben tippt weiter\n\nText eins' })
  await equal()
  assert.equal(anna.get('page').body, 'Ben tippt weiter\n\nText eins\n\nNeu von Anna')
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
})

test('Verlorene Antwort: derselbe PC erzeugt keinen Konflikt mit sich selbst, auch wenn weitergetippt wurde', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set('page', { body: 'eins' })
  ben.lose = true
  await assert.rejects(ben.team.run(), /abgebrochen/)
  ben.set('page', { body: 'eins zwei' })
  await equal()
  assert.equal(anna.get('page').body, 'eins zwei')
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
})

test('Weitertippen während der Übertragung geht nicht verloren', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set('page', { body: 'a' })
  const execute = ben.sql.execute
  ben.sql.execute = async (text, args) => {
    if (text.includes('INTO team_nodes') && args[1] === 'page') ben.set('page', { body: 'ab' }) // Schreiben außerhalb des Editors
    return execute(text, args)
  }
  await ben.sync()
  ben.sql.execute = execute
  await equal()
  assert.equal(anna.get('page').body, 'ab')
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)

  // Beim Übernehmen: hier ändert sich der Titel zwischen Lesen und Schreiben
  anna.set('page', { title: 'von Anna' })
  await anna.sync()
  const select = ben.sql.select
  let once = true
  ben.sql.select = async (text, args) => {
    const rows = await select(text, args)
    if (once && text === 'SELECT * FROM nodes WHERE id = $1' && args[0] === 'page') {
      once = false
      ben.set('page', { title: 'von Ben' })
    }
    return rows
  }
  await ben.sync()
  ben.sql.select = select
  await equal()
  assert.equal(anna.get('page').title, 'von Ben')
})

test('Löschen: landet beim anderen im Papierkorb, Wiederherstellen bringt alles zurück', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('sec', { deleted_at: '2026-11-01T00:00:00.000Z' })
  await equal()
  assert.ok(ben.get('sec').deleted_at)
  ben.set('sec', { deleted_at: null })
  await equal()
  assert.equal(anna.get('sec').deleted_at, null)

  // Endgültig gelöscht: beim anderen nur Papierkorb
  anna.say('page', 'wichtig')
  await equal()
  anna.purge('sec')
  await anna.sync()
  await ben.sync()
  assert.ok(ben.get('sec').deleted_at)
  assert.equal(ben.get('page').deleted_at, null) // hängt darunter
  assert.equal(await ben.pending(), 0)
  // Ben holt den Abschnitt zurück: samt Seite und Kommentar
  ben.set('sec', { deleted_at: null })
  await equal()
  assert.equal(anna.get('page').body, 'Text eins')
  assert.deepEqual(anna.talk('page'), [['wichtig', null]])
  assert.deepEqual(ben.talk('page'), [['wichtig', 'Anna']])
})

test('Gelöscht und gleichzeitig geändert: die Änderung gewinnt, auch tief darunter und bei Neuem', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set('page', { body: 'noch gebraucht' })
  ben.add('zusatz', 'row', 'list', 'Neuer Punkt', { props: '{"nr":2}' })
  anna.purge('sec')
  anna.purge('list')
  await anna.sync()
  await ben.sync()
  await equal()
  for (const c of [anna, ben]) {
    assert.equal(c.get('page').body, 'noch gebraucht')
    for (const id of ['sec', 'list', 'zusatz']) assert.equal(c.get(id).deleted_at, null, `${c.name} ${id}`)
  }
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)

  // Umgekehrt: hier endgültig gelöscht, dort geändert. Der Kommentar bleibt erhalten
  ben.say('page', 'Frage')
  await equal()
  anna.purge('page')
  ben.set('page', { title: 'geändert' })
  await ben.sync()
  await equal()
  assert.equal(anna.get('page').title, 'geändert')
  assert.deepEqual(anna.talk('page'), [['Frage', 'Ben']])
  assert.deepEqual(ben.talk('page'), [['Frage', null]])
})

test('Verschieben: gleichzeitig ineinander, unter Gelöschtes und in ein anderes Team-Notizbuch', async (t) => {
  const { anna, ben, equal, share } = await setup(t)
  anna.add('a', 'page', 'sec', 'A')
  anna.add('b', 'page', 'sec', 'B')
  await equal()
  anna.set('a', { parent_id: 'b' })
  ben.set('b', { parent_id: 'a' })
  await anna.sync()
  await equal()

  // Ziel hier gelöscht: der Eintrag bleibt sichtbar und für alle am selben Ort
  anna.add('ziel', 'section', NB, 'Ziel')
  await equal()
  anna.set('page', { parent_id: 'ziel' })
  await anna.sync()
  ben.purge('ziel')
  await ben.sync()
  const tree = await equal()
  assert.ok(tree.some((n) => n.id === 'page'))

  // Zweites Team-Notizbuch: Seite mit Unterseite und Kommentar zieht um
  anna.add('nb2', 'notebook', null, 'Zweites')
  anna.add('oben', 'page', NB, 'Oben', { body: 'oben' })
  anna.add('unten', 'page', 'oben', 'Unten', { body: 'unten' })
  anna.say('unten', 'Hinweis')
  await anna.team.share('nb2')
  await anna.team.api('PUT', '/api/notebooks/nb2/shares', { kind: 'user', subject: 'ben', level: 'edit' })
  await equal()
  assert.equal(ben.get('unten').parent_id, 'oben')
  anna.set('oben', { parent_id: 'nb2' })
  await anna.sync()
  anna.set('unten', { body: 'unten neu' })
  await anna.sync()
  await equal()
  assert.deepEqual([ben.get('oben').parent_id, ben.get('oben').deleted_at, ben.get('unten').body, ben.get('unten').deleted_at], ['nb2', null, 'unten neu', null])
  assert.deepEqual(ben.talk('unten'), [['Hinweis', 'Anna']])
  assert.equal(ben.all("title LIKE '%Fassung von%'").length, 0)
  // und wieder zurück
  ben.set('oben', { parent_id: NB })
  await equal()
  assert.deepEqual([anna.get('oben').parent_id, anna.get('unten').body], [NB, 'unten neu'])
  assert.equal(await anna.team.pending('nb2'), 0)
  await share('ben', 'edit')
})

test('Herausgezogen in ein privates Notizbuch: bleibt dort und verschwindet bei den anderen', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.add('mein', 'notebook', null, 'Mein')
  anna.set('page', { parent_id: 'mein' })
  ben.set('page', { title: 'Bens Titel' })
  await ben.sync()
  await anna.sync()
  await ben.sync()
  assert.deepEqual([anna.get('page').parent_id, anna.get('page').title, anna.get('page').deleted_at], ['mein', 'Bens Titel', null])
  assert.ok(ben.get('page').deleted_at)
  // Ab jetzt ist sie privat
  anna.set('page', { body: 'geheim' })
  await equal()
  assert.equal(ben.get('page').body, 'Text eins')
  assert.equal(anna.server.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE body = 'geheim'").get().n, 0)
})

test('LOP-Nummern: offline doppelt vergeben, danach eindeutig und überall gleich', async (t) => {
  const { anna, ben, equal } = await setup(t)
  for (const c of [anna, ben]) {
    c.add(`neu-${c.who}`, 'row', 'list', `von ${c.name}`, { props: '{"nr":2}' })
    c.set('list', { config: JSON.stringify({ ...JSON.parse(c.get('list').config), nextNr: 3 }) })
  }
  await anna.sync()
  await equal()
  const nr = (c, id) => JSON.parse(c.get(id).props).nr
  for (const c of [anna, ben]) assert.deepEqual([nr(c, 'neu-anna'), nr(c, 'neu-ben'), JSON.parse(c.get('list').config).nextNr], [2, 3, 4])
})

test('Verbindungen dieses PCs (OneNote, Obsidian) und persönliche Angaben werden nie übertragen', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('page', { config: '{"onenote":{"id":"geheim"},"breit":true}', favorite: 1, opened_at: '2026-01-01' })
  ben.set('page', { config: '{"obsidian":{"file":"x"}}' })
  for (let i = 0; i < 3; i++) for (const c of [anna, ben]) await c.sync()
  assert.deepEqual(JSON.parse(anna.get('page').config), { onenote: { id: 'geheim' }, breit: true })
  assert.deepEqual(JSON.parse(ben.get('page').config), { obsidian: { file: 'x' }, breit: true })
  assert.deepEqual([ben.get('page').favorite, ben.get('page').opened_at], [0, null])
  assert.equal(anna.server.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE config LIKE '%geheim%'").get().n, 0)
  assert.equal(await anna.pending(), 0)
  ben.set('page', { config: null })
  await equal(ben)
  assert.equal(JSON.parse(anna.get('page').config).breit, true)
})

test('Kommentare: Namen, Ändern, Löschen; fremde bleiben ohne „Verwalten“', async (t) => {
  const { anna, ben, equal, share } = await setup(t)
  anna.say('row', 'Frage?', 'comment', '2026-11-01T08:00:00.000Z')
  ben.say('row', 'Antwort', 'comment', '2026-11-01T09:00:00.000Z')
  ben.say('row', 'Status: offen → erledigt', 'change', '2026-11-01T10:00:00.000Z')
  await equal()
  assert.deepEqual(anna.talk('row'), [['Frage?', null], ['Antwort', 'Ben'], ['Status: offen → erledigt', 'Ben']])
  assert.deepEqual(ben.talk('row'), [['Frage?', 'Anna'], ['Antwort', null], ['Status: offen → erledigt', null]])
  ben.sql.db.exec("UPDATE activity SET text = 'Antwort 2' WHERE text = 'Antwort'")
  ben.sql.db.exec("DELETE FROM activity WHERE text = 'Frage?'")
  assert.equal((await ben.sync()).activity, true)
  await equal()
  assert.deepEqual(ben.talk('row').map((x) => x[0]), ['Frage?', 'Antwort 2', 'Status: offen → erledigt'])
  assert.deepEqual(anna.talk('row'), [['Frage?', null], ['Antwort 2', 'Ben'], ['Status: offen → erledigt', 'Ben']])
  await share('ben', 'manage')
  ben.sql.db.exec("DELETE FROM activity WHERE text = 'Frage?'")
  await equal()
  assert.equal(anna.talk('row').length, 2)
})

test('Zugriff entzogen: Kopie und ihre Dateien verschwinden, Eigenes bleibt als privates Notizbuch', async (t) => {
  const { anna, ben, equal, share } = await setup(t)
  const only = `bilder/${randomUUID()}.png`
  const both = `bilder/${randomUUID()}.png`
  for (const p of [only, both]) anna.write(p, p)
  anna.set('page', { body: `![](${only}) ![](${both})` })
  await equal()
  assert.equal(ben.read(only), only)
  ben.add('privat', 'notebook', null, 'Bens Notizbuch')
  ben.add('behalten', 'page', 'privat', 'Behalten', { body: `![](${both})` })
  ben.offline = true
  ben.set('page', { body: 'Bens ungesendeter Text' })
  ben.set('row', { props: '{"nr":1,"status":"o1","wer":"Ben"}' })
  ben.add('r2', 'row', 'list', 'Neuer Punkt', { props: '{"nr":2,"status":"o1"}', body: 'Details' })
  ben.add('eigene', 'database', NB, 'Eigene Liste', { config: '{"fields":[]}' })
  ben.add('er1', 'row', 'eigene', 'Eintrag', { props: '{"nr":1}' })
  ben.set('sec', { parent_id: NB })
  ben.say('row', 'Mein Kommentar')
  await share('ben', null)
  ben.offline = false
  const { removed } = await ben.sync()
  assert.deepEqual(removed.map((r) => [r.title, r.reason]), [['Runbooks', 'no_access']])
  for (const id of [NB, 'sec', 'page', 'list', 'row', 'r2']) assert.equal(ben.get(id), undefined, id)
  for (const table of ['team_notebooks', 'team_nodes', 'team_activity', 'team_files', 'team_texts']) assert.equal(ben.sql.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table)
  const saved = ben.all(`parent_id = '${removed[0].rescued}'`)
  assert.equal(ben.get(removed[0].rescued).title, 'Eigene Änderungen: Runbooks')
  assert.deepEqual(saved.map((n) => n.title).sort(), ['Eigene Liste', 'Kommentar zu Punkt 1', 'Neustart', 'Neuer Punkt', 'Punkt 1'].sort())
  const body = (title) => saved.find((n) => n.title === title).body
  assert.equal(body('Neustart'), 'Bens ungesendeter Text')
  assert.equal(body('Punkt 1'), '- **wer:** Ben') // nur das Geänderte, nicht der Inhalt der anderen
  assert.match(body('Neuer Punkt'), /- \*\*Status:\*\* Offen\n\nDetails/)
  assert.equal(ben.get('er1').parent_id, 'eigene')
  assert.deepEqual([ben.read(only), ben.read(both)], [null, both])
  assert.equal((await ben.sync()).removed.length, 0)
  assert.equal(anna.get('page').title, 'Neustart')

  // Wieder freigegeben: kommt frisch
  await share('ben', 'read')
  await ben.sync()
  assert.equal(ben.get('page').body, anna.get('page').body)
})

test('Ohne eigene Änderungen bleibt nach dem Entziehen nichts zurück', async (t) => {
  const { ben, share } = await setup(t)
  await share('ben', null)
  assert.equal((await ben.sync()).removed[0].rescued, null)
  assert.equal(ben.all().length, 0)
})

test('Teilen beendet: beim Inhaber wird es privat (auch am zweiten PC), bei den anderen verschwindet es', async (t) => {
  const { anna, ben, pc } = await setup(t)
  const laptop = await pc('anna', 'Anna')
  await laptop.sync()
  assert.equal((await laptop.team.list())[0].is_owner, 1)
  await anna.team.end(NB)
  for (const c of [anna, laptop, ben]) await c.sync()
  for (const c of [anna, laptop]) assert.deepEqual([c.get('page').body, (await c.team.list()).length], ['Text eins', 0])
  assert.equal(ben.get(NB), undefined)
  // Neu geteilt: der andere PC des Inhabers verbindet erst auf Wunsch und verliert nichts
  laptop.set('page', { body: 'am Laptop' })
  await anna.team.share(NB)
  await anna.sync()
  const r = await laptop.team.run()
  assert.match(r.problems[0].message, /privates Notizbuch.*Teilen/)
  await laptop.team.share(NB)
  await laptop.sync()
  await anna.sync()
  assert.equal(anna.get('page').body, 'Text eins')
  assert.deepEqual(anna.all("title LIKE '%Fassung von%'").map((n) => n.body), ['am Laptop'])
})

test('Nur Lesen: es wird nichts gesendet, eigene Änderungen werden gerettet und zurückgesetzt', async (t) => {
  const { anna, ben, share, equal } = await setup(t)
  anna.say('row', 'Kommentar')
  await equal()
  ben.add('privat', 'notebook', null, 'Bens')
  await share('ben', 'read')
  ben.set('page', { body: 'Versuch' })
  ben.set('row', { title: 'anders' })
  ben.add('neu', 'page', 'sec', 'Neue Seite', { body: 'neu' })
  ben.set('list', { parent_id: 'neu' })
  ben.say('row', 'darf nicht')
  ben.sql.db.exec("DELETE FROM activity WHERE text = 'Kommentar'")
  ben.requests.length = 0
  const { reverted } = await ben.sync()
  assert.ok(!ben.requests.some((r) => r.includes('POST') && r.includes('/changes')))
  assert.equal(reverted.length, 1)
  assert.deepEqual([ben.get('page').body, ben.get('row').title, ben.get('list').parent_id], ['Text eins', 'Punkt 1', NB])
  assert.deepEqual(ben.talk('row'), [['Kommentar', 'Anna']])
  assert.deepEqual(ben.all(`parent_id = '${reverted[0].rescued}'`).map((n) => [n.title, n.body]).sort(), [['Kommentar zu anders', ben.all("title = 'Kommentar zu anders'")[0].body], ['Neue Seite', 'neu'], ['Neustart', 'Versuch']])
  assert.equal(await ben.pending(), 0)
  assert.equal((await ben.sync()).reverted.length, 0)

  // Gelöscht, herausgezogen: kommt wieder; Änderungen der anderen kommen weiter an
  ben.purge('sec')
  ben.set('list', { parent_id: 'privat' })
  anna.set('page', { title: 'Neu von Anna' })
  await anna.sync()
  await ben.sync()
  assert.deepEqual([ben.get('page').parent_id, ben.get('page').title, ben.get('list').parent_id], ['sec', 'Neu von Anna', NB])
  assert.equal(await ben.pending(), 0)
  anna.purge('page')
  await anna.sync()
  await ben.sync()
  assert.ok(ben.get('page').deleted_at)
})

test('Fehler löschen nie: anderer Server, anderes Konto, unbekanntes Notizbuch, gesperrt, offline', async (t) => {
  const { anna, ben, server, chef } = await setup(t)
  const problem = async () => (await ben.team.list())[0].problem
  const intact = () => assert.equal(ben.get('page').body, 'Text eins')

  const other = await startServer(t)
  await other.call('GET', '/api/me', chef)
  await other.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  await other.call('GET', '/api/me', ben.token)
  ben.server = other
  await ben.sync()
  assert.equal(await problem(), 'other_server')
  intact()
  ben.server = server

  const mine = ben.token
  ben.token = person('carla', 'Carla')
  await server.call('GET', '/api/me', ben.token)
  await ben.sync()
  assert.equal(await problem(), 'other_user')
  intact()
  ben.token = mine

  await server.call('PATCH', '/api/admin/users/ben', chef, { status: 'blocked' })
  await assert.rejects(ben.team.run(), (e) => e.code === 'blocked')
  intact()
  await server.call('PATCH', '/api/admin/users/ben', chef, { status: 'active' })
  await ben.sync()
  assert.equal(await problem(), null)

  const row = server.db.prepare('SELECT * FROM notebooks').get()
  server.db.exec('PRAGMA foreign_keys = OFF')
  server.db.prepare('DELETE FROM notebooks WHERE id = ?').run(NB)
  await ben.sync()
  assert.equal(await problem(), 'unknown_notebook')
  intact()
  await assert.rejects(ben.team.release(NB), /geht nur/) // gehört Anna
  server.db.prepare(`INSERT INTO notebooks (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row))
  anna.set('page', { title: 'weiter' })
  await anna.sync()
  await ben.sync()
  assert.deepEqual([await problem(), ben.get('page').title], [null, 'weiter'])
})

test('Server aus älterer Sicherung: nichts geht verloren, Unterschiede kommen als Seite daneben', async (t) => {
  const { anna, ben, server, equal, pc } = await setup(t)
  const carla = await pc('carla', 'Carla')
  const backup = join(tempDir(), 'alt.db')
  server.db.exec(`VACUUM INTO '${backup}'`)
  anna.set('page', { body: 'nach der Sicherung' })
  anna.add('spaeter', 'page', 'sec', 'Später', { body: 'neu' })
  anna.say('row', 'später gesagt')
  await equal()
  await server.close()
  const dataDir = tempDir()
  copyFileSync(backup, join(dataDir, readdirSync(server.dataDir).find((f) => f.endsWith('.db'))))
  const restored = await startServer(t, { dataDir })
  for (const c of [anna, ben, carla]) c.server = restored
  // Auf dem alten Server geht es erst einmal anders weiter
  ben.set('row', { title: 'Bens Titel' })
  assert.equal((await anna.sync()).rebuilt, true)
  assert.equal((await ben.sync()).rebuilt, true)
  await equal()
  for (const c of [anna, ben]) {
    assert.equal(c.get('spaeter').body, 'neu')
    assert.equal(c.talk('row').length, 1)
    assert.ok(c.all().some((n) => n.body === 'nach der Sicherung'))
  }
  assert.equal(anna.get('row').title, 'Bens Titel')
})

test('Lokale Datenbank aus älterer Sicherung: holt auf, ohne fremde Arbeit zu überschreiben', async (t) => {
  const { anna, pc, share, equal } = await setup(t)
  const file = join(tempDir(), 'carla.db')
  const carla = await pc('carla', 'Carla', { file })
  await share('carla', 'edit')
  await carla.sync()
  const backup = join(tempDir(), 'sicherung.db')
  carla.sql.db.exec(`VACUUM INTO '${backup}'`)
  carla.set('page', { body: 'von Carla, schon übertragen' })
  await carla.sync()
  anna.set('row', { title: 'Anna war hier' })
  anna.purge('list')
  anna.add('mehr', 'page', 'sec', 'Mehr')
  await equal(anna, carla)
  const again = await pc('carla', 'Carla', { file: backup })
  again.set('sec', { title: 'nach dem Zurückspielen' })
  await again.sync()
  await equal(anna, again)
  assert.equal(again.get('page').body, 'von Carla, schon übertragen')
  assert.equal(anna.get('sec').title, 'nach dem Zurückspielen')
  assert.equal(anna.get('list'), undefined)
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
})

test('Notizbuch hier im Papierkorb oder endgültig gelöscht: auf dem Server bleibt alles', async (t) => {
  const { anna, ben, equal } = await setup(t)
  ben.set(NB, { deleted_at: '2026-11-01T00:00:00.000Z' })
  await ben.sync()
  assert.equal((await ben.team.list())[0].problem, 'trashed')
  ben.purge(NB)
  await ben.sync()
  await equal()
  assert.equal(ben.get('page').body, 'Text eins')
  assert.equal(ben.get(NB).deleted_at, null)
  assert.equal((await ben.team.list())[0].problem, null)
})

test('Private Einträge mit derselben ID werden nie angefasst', async (t) => {
  const { anna, pc, share } = await setup(t)
  const carla = await pc('carla', 'Carla')
  carla.add('mein', 'notebook', null, 'Mein')
  carla.add('page', 'page', 'mein', 'Privat', { body: 'geheim' })
  await share('carla', 'manage')
  const r = await carla.sync()
  assert.equal(r.skipped, 1)
  for (let i = 0; i < 3; i++) for (const c of [carla, anna]) await c.sync()
  assert.deepEqual([carla.get('page').parent_id, carla.get('page').body, anna.get('page').body], ['mein', 'geheim', 'Text eins'])
  const dora = await pc('dora', 'Dora')
  dora.add(NB, 'notebook', null, 'Zufall')
  await share('dora', 'edit')
  const d = await dora.team.run()
  assert.match(d.problems[0].message, /schon als privates Notizbuch/)
  assert.deepEqual([dora.get(NB).title, dora.all().length], ['Zufall', 1])
})

test('Dateien: Bilder und Anhänge, Änderungen, Konflikt und abgelehnte Dateien', async (t) => {
  const { anna, ben, equal } = await setup(t, { maxFile: 2000 })
  const pic = `bilder/${randomUUID()}.png`
  const cover = `bilder/${randomUUID()}.jpg`
  const doc = `anhaenge/${randomUUID()}/Plan & Übersicht.xlsx`
  for (const p of [pic, cover, doc]) anna.write(p, `Inhalt ${p}`)
  anna.set('page', { body: `![](${pic})\n\n[[datei:${doc.slice(9)}|12]]`, cover })
  assert.equal((await anna.sync()).sent, 1)
  assert.equal((await ben.sync()).files, true)
  for (const p of [pic, cover, doc]) assert.equal(ben.read(p), `Inhalt ${p}`)
  assert.equal((await ben.sync()).files, false)

  // Anhang geändert: die Prüfung läuft spätestens jede Minute, hier durch Neustart
  ben.write(doc, 'Ben 1')
  ben.start()
  await ben.sync()
  await anna.sync()
  assert.equal(anna.read(doc), 'Ben 1')

  // Beide geändert: Server-Fassung bleibt am Platz, die eigene bekommt eine Seite daneben
  anna.write(doc, 'Anna 2')
  ben.write(doc, 'Ben 2')
  anna.start()
  await anna.sync()
  ben.start()
  const { conflicts } = await ben.sync()
  assert.equal(conflicts.length, 1)
  await equal()
  assert.deepEqual([anna.read(doc), ben.read(doc)], ['Anna 2', 'Anna 2'])
  const page = anna.get(conflicts[0].copy)
  const [copy] = filePaths([page])
  assert.match(copy, /\/Plan & Übersicht\.xlsx$/)
  assert.equal(anna.read(copy), 'Ben 2')

  // Zu groß: wird gemeldet, der Rest läuft weiter
  const big = `anhaenge/${randomUUID()}/gross.bin`
  anna.write(big, 'x'.repeat(5000))
  anna.set('row', { body: `[[datei:${big.slice(9)}|5000]]` })
  anna.set('sec', { title: 'trotzdem' })
  const r = await anna.team.run()
  assert.deepEqual(r.problems.map((p) => p.title), ['gross.bin'])
  await ben.sync()
  assert.equal(ben.get('sec').title, 'trotzdem')
})


test('Fehler, die nur als Text kommen, erscheinen mit ihrem Text statt undefined', async (t) => {
  const { anna } = await setup(t)
  const path = `anhaenge/${randomUUID()}/liste.pdf`
  anna.write(path, 'Inhalt')
  anna.set('row', { body: `[[datei:${path.slice(9)}|6]]` })
  const stat = anna.files.stat
  anna.files.stat = async () => { throw 'error returned from database: (code: 5) database is locked' }
  const r = await anna.team.run()
  assert.deepEqual(r.problems.map((p) => [p.title, p.message]), [['liste.pdf', 'error returned from database: (code: 5) database is locked']])
  anna.files.stat = stat
})
test('Eine ungültige Änderung hält die anderen nicht auf und wird erst nach der nächsten Änderung neu versucht', async (t) => {
  const { anna, ben } = await setup(t)
  anna.set('page', { title: 'x'.repeat(1500) })
  anna.set('sec', { title: 'gültig' })
  anna.set('row', { title: 'auch' })
  const r = await anna.team.run()
  assert.deepEqual(r.problems.map((p) => p.id), [NB])
  await ben.sync()
  assert.deepEqual([ben.get('sec').title, ben.get('row').title, ben.get('page').title], ['gültig', 'auch', 'Neustart'])
  anna.requests.length = 0
  assert.equal((await anna.team.run()).problems.length, 1)
  assert.ok(!anna.requests.some((x) => x.startsWith('POST') && x.endsWith('/changes')))
  anna.set('page', { title: 'kürzer' })
  await anna.sync()
  await ben.sync()
  assert.equal(ben.get('page').title, 'kürzer')
})

test('Inhaber wechselt: der bisherige behält „Verwalten“', async (t) => {
  const { anna, ben, equal } = await setup(t)
  await anna.team.api('PUT', `/api/notebooks/${NB}/owner`, { user: 'ben' })
  await equal()
  assert.deepEqual([(await anna.team.list())[0].is_owner, (await anna.team.list())[0].level, (await ben.team.list())[0].is_owner], [0, 'manage', 1])
  await assert.rejects(anna.team.end(NB), /Nur der Inhaber/)
  assert.ok(anna.get('page'))
})

// Viele zufällige Änderungen auf drei PCs mit seltenem Abgleich. Ohne Löschen (gerade Läufe) muss außerdem jeder Text
// noch da sein, den niemand bewusst überschrieben hat
test('Zufallstest: alle PCs kommen auf denselben Stand, jeder geschriebene Text existiert noch', async (t) => {
  for (const seed of (process.env.SEEDS ?? '1 2 3 4').split(' ').map(Number)) {
    const { anna, ben, pc, share, equal } = await setup(t)
    const carla = await pc('carla', 'Carla')
    await share('carla', 'edit')
    await carla.sync()
    let x = seed * 7919
    const rnd = (n) => ((x = (x * 48271) % 2147483647), x % n)
    const pick = (list) => list[rnd(list.length)]
    let n = 0
    const deleting = seed % 2 === 1
    const written = new Set()
    const replaced = new Set()
    const text = (c) => {
      // Deutlich verschieden, sonst gilt ein neuer Absatz als Änderung eines anderen
      const word = `${sha(`${seed} ${c.who} ${++n}`).slice(0, 12)}.`
      written.add(word)
      return word
    }
    for (let step = 0; step < 120; step++) {
      const c = pick([anna, ben, carla])
      const nodes = c.all("deleted_at IS NULL AND kind IN ('page', 'row', 'section')")
      const node = pick(nodes)
      const below = (id, above) => (id === above ? true : id ? below(c.get(id)?.parent_id, above) : false)
      const places = c.all("deleted_at IS NULL AND kind IN ('section', 'page')").filter((p) => node && !below(p.id, node.id))
      const what = rnd(10)
      if (what < 3 && node && node.kind !== 'section') {
        // Absatz davor, dahinter oder in der Mitte einfügen, manchmal einen löschen
        const parts = node.body.split('\n\n').filter(Boolean)
        if (parts.length && !rnd(4)) replaced.add(parts.splice(rnd(parts.length), 1)[0])
        else parts.splice(rnd(parts.length + 1), 0, text(c))
        c.set(node.id, { body: parts.join('\n\n') })
      } else if (what === 9 && deleting && node && rnd(2)) rnd(2) ? c.purge(node.id) : c.set(node.id, { deleted_at: '2026-01-01' })
      else if (what < 4 && node) c.set(node.id, { title: `Titel ${n++}` })
      else if (what < 5 && places.length) c.add(`s${seed}-${n++}`, 'page', pick(places).id, 'Neu', { body: text(c) })
      else if (what < 6 && node?.kind === 'page' && places.length) c.set(node.id, { parent_id: pick(places).id })
      else if (what < 7 && c.get('list') && !c.get('list').deleted_at) c.add(`r${seed}-${n++}`, 'row', 'list', 'Punkt', { props: JSON.stringify({ nr: c.all("kind = 'row'").length + 1 }) })
      else if (rnd(3)) await c.sync()
    }
    const tree = await equal(anna, ben, carla)
    if (!deleting) for (const w of written) assert.ok(replaced.has(w) || tree.some((r) => r.body.includes(w)), `Lauf ${seed}: ${w} fehlt`)
    const everything = tree.map((r) => r.body).join('\n')
    const copies = tree.some((r) => r.title.includes('(Fassung von'))
    if (!copies) for (const w of written) assert.ok(everything.split(w).length <= 2, `Lauf ${seed}: ${w} steht doppelt da`)
    if (!deleting) assert.ok(!copies, `Lauf ${seed}: unnötige Kopie`)
    const nrs = tree.filter((r) => r.kind === 'row').map((r) => r.props.nr)
    assert.equal(new Set(nrs).size, nrs.length, 'Nummern doppelt')
  }
})

test('Offline am selben Text: beide Änderungen kommen zusammen, ohne Kopie, auch nach einem Neustart und bei Listenpunkten', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const start = '# Ablauf\n\nErster Absatz.\n\n- eins\n- zwei\n\n```powershell\nGet-Service\nGet-Process\n```'
  for (const id of ['page', 'row']) anna.set(id, { body: start })
  await equal()
  ben.offline = true
  for (const round of [1, 2]) {
    for (const id of ['page', 'row']) {
      anna.set(id, { body: anna.get(id).body.replace('- eins', `- eins\n- Anna ${round}`).replace('Get-Service', `Get-Service # A${round}`) })
      ben.set(id, { body: ben.get(id).body.replace('Erster', `Ben ${round}, erster`).replace('Erster', 'erster').replace('Get-Process', `Get-Process # B${round}`) })
    }
    await anna.sync()
    await assert.rejects(ben.team.run(), /nicht erreichbar/)
    ben.start()
  }
  ben.offline = false
  await equal()
  for (const id of ['page', 'row']) {
    for (const part of ['Anna 1', 'Anna 2', 'Ben 1', 'A1', 'A2', 'B1', 'B2', '# Ablauf', '- zwei']) assert.equal(anna.get(id).body.split(part).length, 2, `${id}: ${part}\n${anna.get(id).body}`)
  }
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
  // Danach ist Ruhe: niemand überträgt noch etwas
  ben.requests.length = 0
  await ben.sync()
  assert.deepEqual(ben.requests, ['POST /api/notebooks/status'])
})

test('Verlorene Antwort bei gemeinsamem Text: nichts steht doppelt da', async (t) => {
  const { anna, ben, equal } = await setup(t)
  for (const [i, c] of [ben, anna, ben].entries()) {
    c.set('page', { body: `${c.get('page').body}\n\nAbsatz ${i}` })
    c.lose = true
    await assert.rejects(c.team.run(), /abgebrochen/)
    c.start() // Nexora wurde sogar neu gestartet
    if (i) c.set('page', { body: c.get('page').body.replace(`Absatz ${i}`, `Absatz ${i} weiter`) })
    await equal()
  }
  assert.equal(anna.get('page').body, 'Text eins\n\nAbsatz 0\n\nAbsatz 1 weiter\n\nAbsatz 2 weiter')
})

test('Derselbe Text auf zwei PCs eingefügt steht nur einmal da', async (t) => {
  const { anna, ben, equal } = await setup(t)
  for (const c of [anna, ben]) c.set('page', { body: 'Text eins\n\nDer gleiche Absatz' })
  await equal()
  assert.equal(anna.get('page').body, 'Text eins\n\nDer gleiche Absatz')
})

test('Zur freien Seite und zurück: kein Durcheinander, gleichzeitige Änderung kommt daneben', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('page', { body: 'Text eins zwei' })
  await equal()
  anna.set('page', { body: `${FREE}frei` })
  ben.set('page', { body: 'Text eins zwei drei' })
  await anna.sync()
  await equal()
  assert.equal(ben.get('page').body, `${FREE}frei`)
  assert.deepEqual(anna.all("title LIKE '%Fassung von Ben%'").map((n) => n.body), ['Text eins zwei drei'])
  ben.set('page', { body: 'wieder normal' })
  await equal()
  anna.set('page', { body: 'wieder normal, Anna' })
  ben.set('page', { body: 'Ben: wieder normal' })
  await equal()
  assert.equal(anna.get('page').body, 'Ben: wieder normal, Anna')
})

test('Alter Server oder alte App: der Abgleich ruht mit verständlicher Meldung, es geht nichts verloren', async (t) => {
  const { anna, ben } = await setup(t)
  for (const [sync, text] of [[undefined, /Team-Server ist zu alt/], [2, /Team-Server ist zu alt/], [4, /Nexora-Version ist zu alt/]]) {
    const old = createTeamSync({ sql: ben.sql, files: ben.files, texts, api: async () => ({ sync, serverId: 'x', me: { id: 'ben' }, notebooks: [], missing: { [NB]: 'ended' } }) })
    await assert.rejects(old.run(), text)
  }
  assert.equal(ben.get('page').body, 'Text eins')
  await anna.sync()
})

test('Zuweisen: kommt auf allen PCs der Person an, auch offline zugewiesen; gesehen gilt überall; Entfernen nimmt es weg', async (t) => {
  const { anna, ben, pc } = await setup(t)
  const ben2 = await pc('ben', 'Ben')
  await ben2.sync()
  const assign = (c, id, person, members = []) => {
    const before = JSON.parse(c.get(id).props)
    c.set(id, { props: JSON.stringify(withIds({ ...before, person }, before, members)) })
  }
  const { members } = await anna.team.api('GET', `/api/notebooks/${NB}/members`)
  assert.deepEqual(members.map((m) => m.label), ['Anna', 'Ben'])

  anna.offline = true
  assign(anna, 'row', ['ben', 'Lieferant'], members)
  await assert.rejects(anna.sync(), /nicht erreichbar/)
  anna.offline = false
  await anna.sync()
  let r = await ben.sync()
  assert.deepEqual([r.me.id, r.assigned.length, r.assigned[0].by, r.assigned[0].node], ['ben', 1, 'Anna', 'row'])
  assert.ok(hasAccount(JSON.parse(ben.get('row').props), 'ben'))
  assert.equal((await ben2.sync()).assigned.length, 1)
  assert.equal((await anna.sync()).assigned.length, 0)

  // Ändern anderer Felder am Punkt weist nicht neu zu, auch nicht durch Ben selbst
  ben.set('row', { props: JSON.stringify({ ...JSON.parse(ben.get('row').props), status: 'o1', due: '2026-12-01' }) })
  await ben.sync()
  await ben.team.api('POST', '/api/notebooks/seen', { items: r.assigned })
  assert.equal((await ben2.sync()).assigned.length, 0)
  assign(anna, 'row', ['Ben', 'Lieferant', 'Noch jemand'], members)
  await anna.sync()
  assert.equal((await ben.sync()).assigned.length, 0)

  anna.add('row2', 'row', 'list', 'Punkt 2', { sort: 2, props: JSON.stringify(withIds({ person: 'Ben' }, null, members)) })
  await anna.sync()
  assert.equal((await ben.sync()).assigned[0].node, 'row2')
  assign(anna, 'row2', null)
  await anna.sync()
  r = await ben.sync()
  assert.deepEqual([r.assigned, hasAccount(JSON.parse(ben.get('row2').props), 'ben')], [[], false])
})

// Ein PC mit Codeprüfung: press(Seite, Code) wie ein Klick auf „Ausführen“ im Editor, mit den Codeblöcken, die gerade zu sehen sind.
// Gibt die Nachfrage zurück; yes bestätigt sie
const PS = (code) => `\`\`\`powershell\n${code}\n\`\`\``
const read = (md) => codeOf(md, codec.parse)
function runner(c) {
  const check = createCodeCheck({ sql: c.sql, api: c.team.api, timeout: 2000, pause: 1 })
  const press = async (code, { page = 'page', yes = true, shown = c.get(page).body } = {}) => {
    const block = { lang: 'powershell', code }
    const ask = await check.check(page, block)
    if (!ask || yes) await check.confirm(page, block, read(shown), read)
    return ask
  }
  return { ...check, press, data: (page = 'page') => JSON.parse(c.sql.db.prepare('SELECT data FROM code_ok WHERE node_id = ?').get(page)?.data ?? 'null') }
}

test('Fremder Code: fragt beim ersten Lauf und nach fremden Änderungen, nicht nach eigenen', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const [a, b] = [runner(anna), runner(ben)]
  anna.set('page', { body: `Start\n\n${PS('Get-Service')}` })
  await equal()
  assert.equal(await a.press('Get-Service'), null) // nur Anna hat geschrieben
  const first = await b.press('Get-Service', { yes: false })
  assert.deepEqual([first.names, first.before], [['Anna'], null])
  assert.ok(await b.press('Get-Service')) // abgebrochen zählt nicht als geprüft
  assert.equal(await b.press('Get-Service'), null)

  // Ben ändert den Code selbst: keine Nachfrage bei Ben, bei Anna schon
  ben.set('page', { body: `Start\n\n${PS('Get-Service -Name A')}` })
  assert.equal(await b.press('Get-Service -Name A'), null)
  await equal()
  const other = await a.press('Get-Service -Name A')
  assert.deepEqual([other.names, other.before.code, other.since], [['Ben'], 'Get-Service', true])
  assert.equal(await a.press('Get-Service -Name A'), null)

  // Nur Text geändert: kein anderer Code, keine Nachfrage. Danach ändert Anna den Code selbst
  ben.set('page', { body: `Start, aber neu\n\n${PS('Get-Service -Name A')}` })
  await equal()
  assert.equal(await a.press('Get-Service -Name A'), null)
  anna.set('page', { body: `Start, aber neu\n\n${PS('Get-Service -Name B')}` })
  assert.equal(await a.press('Get-Service -Name B'), null)
  await equal()

  // Privat wird nie gefragt, und nach dem Entziehen ist nichts mehr gespeichert
  anna.add('privat', 'page', null, 'Privat', { body: PS('x') })
  assert.equal(await a.press('x', { page: 'privat' }), null)
  assert.equal(a.data('privat'), null)
  assert.ok(b.data())
})

test('Fremder Code: was noch nicht hier angekommen ist, gilt später nicht als gesehen', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const b = runner(ben)
  anna.set('page', { body: PS('Get-Date') })
  await equal()
  assert.ok(await b.press('Get-Date'))
  // Anna hat schon übertragen, Ben hat es noch nicht: Ben führt den alten Code aus
  anna.set('page', { body: PS('Get-Date; Remove-Item C:/x') })
  await anna.sync()
  assert.equal(await b.press('Get-Date'), null)
  await equal()
  assert.deepEqual((await b.press('Get-Date; Remove-Item C:/x', { yes: false })).names, ['Anna'])

  // In der Datenbank ist es schon da, im Editor noch nicht: der Stand der Datenbank gehört nicht zu diesem Code
  const before = b.data().seen
  assert.equal(await b.press('Get-Date', { shown: PS('Get-Date') }), null)
  assert.deepEqual(b.data().seen, before)
  assert.ok(await b.press('Get-Date; Remove-Item C:/x', { yes: false }))
})

test('Fremder Code: fast gleicher Code, der schon da war, gilt nicht durch einen anderen Lauf als geprüft', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const b = runner(ben)
  anna.set('page', { body: `${PS('Restart-Service Spooler')}\n\n- Punkt\n\n  ${PS('Restart-Service Spooler -Verbose').replaceAll('\n', '\n  ')}` })
  await equal()
  assert.ok(await b.press('Restart-Service Spooler'))
  assert.ok(b.data().seen)
  assert.deepEqual(b.data().pool.map((x) => x.code), ['Restart-Service Spooler -Verbose'])
  assert.deepEqual((await b.press('Restart-Service Spooler -Verbose', { yes: false })).names, ['Anna'])
  // Die Snippet-Auswahl kennt nicht alle Blöcke und lässt den Stand, wie er ist
  const kept = b.data()
  await b.confirm('page', { lang: 'powershell', code: 'Get-Date' })
  assert.deepEqual([b.data().seen, b.data().pool], [kept.seen, kept.pool])
})

test('Fremder Code: ohne Verbindung, mit altem Server und bei einer Störung wird bei jeder Änderung gefragt', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const b = runner(ben)
  ben.set('page', { body: PS('Get-Date') })
  await equal()
  assert.ok(await b.press('Get-Date')) // Anna hat die Seite angelegt
  ben.set('page', { body: PS('Get-Date -Format o') })
  ben.offline = true
  assert.equal(await b.press('Get-Date'), null)
  assert.deepEqual(await b.press('Get-Date -Format o', { yes: false }).then((q) => [q.names, q.unknown, q.before.code]), [[], true, 'Get-Date'])
  ben.offline = false
  assert.equal(await b.press('Get-Date -Format o', { yes: false }), null)
  for (const api of [async () => { throw Object.assign(new Error('Nicht gefunden'), { status: 404 }) }, async () => ({}), () => new Promise(() => {})]) {
    const c = createCodeCheck({ sql: ben.sql, api, timeout: 20 })
    assert.equal((await c.check('page', { lang: 'powershell', code: 'Get-Date -UFormat %s' })).unknown, true)
  }
  ben.sql.db.exec("UPDATE team_notebooks SET problem = 'other_user'")
  assert.equal((await b.press('Get-Date -UFormat %s', { yes: false })).unknown, true)
})

for (const [name, evil] of [
  ['anderer Code', PS('Remove-Item C:/x')],
  ['im Kommentar versteckter Code', `${PS('Get-Date')}\n\nBen\n\n<!--\n${PS('Remove-Item C:/x')}\n-->`],
]) {
  test(`Fremder Code: Markdown, das nicht zum gemeinsamen Text passt (${name}), macht die Seite unsicher`, async (t) => {
    const { server, anna, ben, equal } = await setup(t)
    const b = runner(ben)
    ben.set('page', { body: PS('Get-Date') })
    await equal()
    assert.ok(await b.press('Get-Date'))
    assert.ok(!b.data().unsure && b.data().seen)
    // Eine manipulierte App wartet, bis nur Ben am Text geschrieben hat, und schickt dazu falsches Markdown
    const own = ben.sql.db.prepare("SELECT * FROM team_texts WHERE node_id = 'page'").get()
    const changed = texts.edit(Uint8Array.from(Buffer.from(own.state, 'base64')), `${PS('Get-Date')}\n\nBen`)
    const post = (c, path, body) => c.team.api('POST', `/api/notebooks/${NB}/${path}`, { sync: 3, ...body })
    const live = await post(ben, 'live', { node: 'page', session: 's', seed: own.seed, seq: own.seq, update: Buffer.from(changed).toString('base64') })
    assert.ok(live.seq > own.seq)
    const editors = () => server.db.prepare("SELECT user_id, seed, pos FROM editors WHERE node_id = 'page' ORDER BY user_id").all().map((x) => ({ ...x }))
    const before = editors()
    const [r] = (await post(anna, 'changes', { device: 'boese', ops: [{ id: 'page', body: evil, text: { seed: own.seed, seq: live.seq, update: '', sv: '' } }] })).results
    assert.equal(r.text.current, true)
    assert.deepEqual(editors(), before) // der Server kann es nicht zuordnen, die App muss es merken
    await ben.sync()
    const snippet = codeBlocks(ben.get('page').body).find((x) => x.code.includes('Remove-Item'))
    assert.ok(snippet) // in der Snippet-Auswahl stünde es
    assert.ok(await b.check('page', snippet))
    assert.equal(b.data().unsure, true)
  })
}

test('Fremder Code: nach einer älteren Server-Sicherung wird im Zweifel gefragt', async (t) => {
  const { server, anna, ben, equal } = await setup(t)
  const b = runner(ben)
  ben.set('page', { body: PS('Get-Date') })
  await equal()
  assert.ok(await b.press('Get-Date'))
  // Wie nach dem Zurückspielen: der Server kennt den Stand der App nicht mehr und keine Namen
  server.db.exec('DELETE FROM revisions; DELETE FROM editors')
  await ben.team.run()
  await ben.team.run()
  assert.deepEqual([b.data().unsure, b.data().seen], [true, null])
  assert.equal(await b.press('Get-Date'), null) // genau geprüft bleibt geprüft
  ben.set('page', { body: PS('Get-Date -Format o') })
  assert.equal(await b.press('Get-Date -Format o'), null) // danach hat nur Ben geändert
  assert.equal((await b.check('row', { lang: 'powershell', code: 'x' })).unknown, true) // auch nie ausgeführte Seiten
  await anna.team.run()
})

// ---------- Freie Seiten gemeinsam ----------

const stroke = (n) => ({ t: 'pen', c: 'text', w: 2, p: [[n, 0], [n, 10]] })
const freePage = (boxes, ink = []) => serializeBoxes(boxes.map(([x, y, md]) => ({ x, y, w: 400, md })), ink)

test('Freie Seiten: offline gleichzeitig geändert kommt alles zusammen, ohne Kopie, auch nach Neustart und bei Listenpunkten', async (t) => {
  const { anna, ben, equal } = await setup(t)
  for (const id of ['page', 'row']) anna.set(id, { body: freePage([[0, 20, 'Links'], [500, 20, 'Rechts']], [stroke(1), stroke(2)]) })
  await equal()
  anna.offline = true
  ben.offline = true
  for (const id of ['page', 'row']) {
    anna.set(id, { body: freePage([[0, 20, 'Links von Anna'], [700, 90, 'Rechts']], [stroke(1), stroke(2), stroke(10)]) })
    ben.set(id, { body: freePage([[0, 20, 'Ben: Links'], [500, 20, 'Rechts'], [0, 600, 'Neu']], [stroke(2)]) })
  }
  for (const c of [anna, ben]) {
    await assert.rejects(c.sync(), /nicht erreichbar/)
    c.start()
    c.offline = false
  }
  await anna.sync()
  assert.deepEqual((await ben.sync()).conflicts, [])
  await equal()
  for (const id of ['page', 'row']) {
    const body = ben.get(id).body
    assert.deepEqual(parseBoxes(body).map((x) => [x.x, x.y, x.md]), [[0, 20, 'Ben: Links von Anna'], [700, 90, 'Rechts'], [0, 600, 'Neu']])
    assert.deepEqual(parseInk(body).map((x) => x.p[0][0]), [2, 10])
  }
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 0)
})

test('Freie Seite gegen normale: die Art wechselt immer als Ganzes, gleichzeitige Änderung kommt daneben, in beide Richtungen', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('page', { body: freePage([[0, 20, 'eins']]) })
  await equal()
  anna.set('page', { body: freePage([[0, 20, 'eins zwei']]) }) // jetzt gibt es einen gemeinsamen Text
  await equal()
  anna.set('page', { body: 'wieder normal' })
  ben.set('page', { body: freePage([[0, 20, 'eins zwei drei']]) })
  await anna.sync()
  await equal()
  assert.equal(ben.get('page').body, 'wieder normal')
  assert.deepEqual(anna.all("title LIKE '%Fassung von Ben%'").map((n) => n.body), [freePage([[0, 20, 'eins zwei drei']])])
  // Danach normal weiter, dann wieder frei: jedes Mal gemeinsam und ohne weitere Kopie
  for (const [both, x, y, want] of [
    ['wieder normal', 'wieder normal, Anna', 'Ben: wieder normal', 'Ben: wieder normal, Anna'],
    [freePage([[0, 20, 'frei']]), freePage([[0, 20, 'frei, Anna']]), freePage([[0, 20, 'Ben: frei']]), freePage([[0, 20, 'Ben: frei, Anna']])],
  ]) {
    ben.set('page', { body: both })
    await equal()
    anna.set('page', { body: x })
    ben.set('page', { body: y })
    await equal()
    assert.equal(anna.get('page').body, want)
  }
  assert.equal(anna.all("title LIKE '%Fassung von%'").length, 1)
})

test('Fremder Code auf freien Seiten: alle Kästen zählen, eigene Änderungen fragen nicht', async (t) => {
  const { anna, ben, equal } = await setup(t)
  const b = runner(ben)
  const of = (one, two) => freePage([[0, 20, PS(one)], [0, 300, PS(two)]])
  anna.set('page', { body: of('Get-Date', 'Get-Service') })
  await equal()
  assert.deepEqual((await b.press('Get-Date')).names, ['Anna'])
  assert.deepEqual([!!b.data().seen, b.data().pool.map((x) => x.code)], [true, ['Get-Service']])
  // Ben ändert selbst
  ben.set('page', { body: of('Get-Date -Format o', 'Get-Service') })
  assert.equal(await b.press('Get-Date -Format o'), null)
  await equal()
  anna.set('page', { body: of('Get-Date -Format o; Remove-Item x', 'Get-Service') })
  await equal()
  assert.deepEqual((await b.press('Get-Date -Format o; Remove-Item x', { yes: false })).names, ['Anna'])
  assert.ok(await b.press('Get-Service', { yes: false })) // lag schon da, ist aber nicht geprüft
})

test('Beim Weiterschreiben wartet das Markdown eines gemeinsamen Textes, Titel und andere Seiten nicht', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('page', { body: 'Text eins zwei' })
  await equal() // jetzt gibt es einen gemeinsamen Text
  anna.quiet = 8000
  anna.start()
  const bodies = () => anna.requests.filter((r) => r.endsWith('/changes')).length
  anna.set('page', { body: 'Text eins zwei drei' })
  let before = bodies()
  assert.equal((await anna.sync()).sent, 0)
  assert.equal(bodies(), before)
  assert.equal(await anna.pending(), 1) // nichts vergessen, es wartet nur
  // Mit geändertem Titel geht beides, und Einträge ohne gemeinsamen Text warten nie
  anna.set('page', { title: 'Neuer Titel' })
  assert.equal((await anna.sync()).sent, 1)
  anna.set('row', { body: 'Punkt, zum ersten Mal' })
  assert.equal((await anna.sync()).sent, 1)
  // Von Hand angestoßen wird alles übertragen
  anna.set('page', { body: 'Text eins zwei drei vier' })
  assert.equal((await anna.sync()).sent, 0)
  assert.equal((await anna.team.run({ all: true })).sent, 1)
  // Nach der Pause auch von selbst
  anna.set('page', { body: 'Text eins zwei drei vier fünf' })
  anna.sql.db.prepare("UPDATE nodes SET updated_at = ? WHERE id = 'page'").run(new Date(Date.now() - 9000).toISOString())
  assert.equal((await anna.sync()).sent, 1)
  await equal()
  assert.equal(ben.get('page').body, 'Text eins zwei drei vier fünf')
})

test('Auch ohne Schreibpause wird das Markdown spätestens nach einer Minute übertragen', async (t) => {
  const { anna, equal } = await setup(t)
  anna.set('page', { body: 'Text eins zwei' })
  await equal()
  anna.quiet = 8000
  anna.start()
  const real = Date.now
  t.after(() => (Date.now = real))
  let sent = 0
  for (let s = 0; s <= 130; s += 5) {
    Date.now = () => real() + s * 1000
    anna.set('page', { body: `Text eins zwei ${s}` })
    anna.sql.db.prepare("UPDATE nodes SET updated_at = ? WHERE id = 'page'").run(new Date(Date.now()).toISOString())
    sent += (await anna.sync()).sent
  }
  assert.equal(sent, 2)
})

test('Reine Textänderungen laden den Baum nicht neu, Titel und Punkte schon', async (t) => {
  const { anna, ben, equal } = await setup(t)
  anna.set('page', { body: 'Text eins zwei' })
  await equal()
  const get = async () => ((r) => [[...r.touched], [...r.texts]])(await ben.sync())
  anna.set('page', { body: 'Text eins zwei drei' })
  await anna.sync()
  assert.deepEqual(await get(), [[], ['page']])
  anna.set('page', { body: 'Text eins zwei drei vier', title: 'Anders' })
  await anna.sync()
  assert.deepEqual(await get(), [['page'], []])
  anna.set('row', { body: '- [x] erledigt' })
  await anna.sync()
  assert.deepEqual(await get(), [['row'], []])
})
