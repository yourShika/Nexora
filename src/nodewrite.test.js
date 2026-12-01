import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { nodeSets, reserveSql } from './nodewrite.js'

// Wie db.js: $1, $2, … und jeder Parameter muss benutzt werden
function store(props, config = null) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE nodes (id TEXT, title TEXT, props TEXT, config TEXT)')
  const text = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : v)
  db.prepare("INSERT INTO nodes VALUES ('a', 'Titel', ?, ?)").run(text(props), text(config))
  const read = () => {
    const r = db.prepare('SELECT * FROM nodes').get()
    return { title: r.title, props: JSON.parse(r.props), config: JSON.parse(r.config) }
  }
  const write = (fields, base) => {
    const { sets, args } = nodeSets(fields, base)
    if (!sets.length) return 0
    const sql = `UPDATE nodes SET ${sets.join(', ')}`
    assert.equal(Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]))), args.length)
    return Number(db.prepare(sql).run(Object.fromEntries(args.map((v, i) => [`$${i + 1}`, v]))).changes)
  }
  return { read, write }
}

test('Zwei Fenster ändern verschiedene Felder desselben Punkts: beides bleibt', () => {
  const start = { status: 'offen', due: null, nr: 7 }
  // So war es vorher: ohne base wird alles ersetzt, und der Status springt zurück
  const before = store(start)
  before.write({ props: { ...start, status: 'erledigt' } })
  before.write({ props: { ...start, due: '2026-12-24' } })
  assert.equal(before.read().props.status, 'offen')

  const { read, write } = store(start)
  write({ props: { ...start, status: 'erledigt' } }, { props: start })
  write({ props: { ...start, due: '2026-12-24' } }, { props: start }) // kennt den Status noch nicht
  assert.deepEqual(read().props, { status: 'erledigt', due: '2026-12-24', nr: 7 })
})

test('Einstellungen einer Liste: eine Spaltenbreite setzt die nächste Nummer nicht zurück', () => {
  const start = { nextNr: 7, widths: {}, fields: [{ id: 'a' }] }
  const { read, write } = store(null, start)
  write({ config: { ...start, nextNr: 9 } }, { config: start })
  write({ config: { ...start, widths: { a: 200 } } }, { config: start })
  assert.deepEqual(read().config, { nextNr: 9, widths: { a: 200 }, fields: [{ id: 'a' }] })
})

test('Werte kommen genau an: leer, entfernt, falsch, Listen und Objekte als Ganzes, Umlaute und Anführungszeichen', () => {
  const start = { weg: 1, leer: 'x', an: true, person: ['Anna', 'Ben'], personIds: { Anna: '1', Ben: '2' }, 'f-1 ä.b': 'alt' }
  const next = { leer: null, an: false, person: ['Ben'], personIds: { Ben: '2' }, 'f-1 ä.b': 'ne"u \\ \'x\' $1', neu: 0 }
  const { read, write } = store(start)
  assert.equal(write({ props: next, title: 'Neuer Titel' }, { props: start }), 1)
  assert.deepEqual(read(), { title: 'Neuer Titel', props: next, config: null })
})

test('Ohne bisherigen Wert, mit kaputtem Wert und beim Leeren', () => {
  for (const broken of [null, 'kein json', '[1]']) {
    const { read, write } = store(broken)
    write({ props: { status: 'offen' } }, { props: null })
    assert.deepEqual(read().props, { status: 'offen' }, String(broken))
  }
  const { read, write } = store({ a: 1 })
  write({ props: null }, { props: { a: 1 } })
  assert.equal(read().props, null)
})

test('Nichts geändert: keine Anweisung. Schlüssel, die SQLite nicht sicher findet: alles ersetzen', () => {
  const { read, write } = store({ a: [1], b: { c: 1 } })
  assert.equal(write({ props: { b: { c: 1 }, a: [1] } }, { props: { a: [1], b: { c: 1 } } }), 0)
  write({ props: { a: [1], 'x"y': 2 } }, { props: { a: [1], b: { c: 1 } } })
  assert.deepEqual(read().props, { a: [1], 'x"y': 2 })
})

const LIST = "CREATE TABLE nodes (id TEXT, parent_id TEXT, kind TEXT, props TEXT, config TEXT, updated_at TEXT, deleted_at TEXT); INSERT INTO nodes (id, kind, config) VALUES ('l', 'database', '{\"nextNr\":7,\"prefix\":\"LOP\"}')"
// Das SQL-Plugin übergibt jede Zahl als Kommazahl. node:sqlite macht das bei JS-Zahlen genauso
const reserve = (db, count = 1, guard) => db.prepare(reserveSql(guard)).get({ $1: 'l', $2: count, $3: 'jetzt' })?.first

test('Nummern reservieren: ganze Zahlen, mehrere auf einmal, vergebene zählen mit, auch im Papierkorb', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(LIST)
  const config = () => db.prepare("SELECT config FROM nodes WHERE id = 'l'").get().config
  assert.deepEqual([reserve(db), reserve(db, 3), reserve(db)], [7, 8, 11])
  assert.equal(config(), '{"nextNr":12,"prefix":"LOP"}') // nicht 12.0
  // Strg+Z hat den Zähler zurückgesetzt, Punkt 12 liegt im Papierkorb, ein anderer hat kaputte Felder
  db.exec("INSERT INTO nodes VALUES ('a', 'l', 'row', '{\"nr\":12}', NULL, NULL, 'x'), ('b', 'l', 'row', 'kaputt', NULL, NULL, NULL), ('c', 'andere', 'row', '{\"nr\":99}', NULL, NULL, NULL)")
  db.exec("UPDATE nodes SET config = json_set(config, '$.nextNr', 3) WHERE id = 'l'")
  assert.deepEqual([reserve(db), reserve(db)], [13, 14])
  // Kein Schreibrecht oder keine Liste: nichts vergeben, nichts geändert
  assert.equal(reserve(db, 1, ' AND 0'), undefined)
  db.exec("UPDATE nodes SET config = '{}' WHERE id = 'l'")
  assert.equal(reserve(db), 13) // ohne Zähler zählen die vorhandenen Punkte
  db.exec("UPDATE nodes SET kind = 'page' WHERE id = 'l'")
  assert.equal(reserve(db), undefined)
})

test('Nummern reservieren: zwei Verbindungen abwechselnd bekommen nie dieselbe', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nexora-nr-'))
  const file = join(dir, 'x.db')
  const [a, b] = [new DatabaseSync(file), new DatabaseSync(file)]
  t.after(() => (a.close(), b.close(), rmSync(dir, { recursive: true, force: true })))
  a.exec(LIST)
  const got = Array.from({ length: 20 }, (_, i) => reserve(i % 3 ? a : b, 1 + (i % 2)))
  assert.equal(new Set(got).size, 20)
  assert.ok(got.every((x, i) => !i || x === got[i - 1] + 1 + ((i - 1) % 2)))
})
