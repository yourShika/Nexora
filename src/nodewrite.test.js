import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { nodeSets } from './nodewrite.js'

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
