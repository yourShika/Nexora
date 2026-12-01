import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bulkChanges, bulkFields, oneMessage, pick, takeNumber } from './bulk.js'
import { lopConfig } from './fields.js'
import { findHits, MAX_HITS } from './find.js'
import { createInOrder, readSettled } from './inorder.js'
import { treeKey } from './treekeys.js'

const found = (parts, query) =>
  findHits(parts.map(([block, text]) => ({ block, text })), query).map(({ from, to }) => {
    if (from[0] === to[0]) return parts[from[0]][1].slice(from[1], to[1])
    return parts[from[0]][1].slice(from[1]) + parts.slice(from[0] + 1, to[0]).map((p) => p[1]).join('') + parts[to[0]][1].slice(0, to[1])
  })

test('Suchen: ohne Groß- und Kleinschreibung, über fette Wortteile hinweg, aber nicht über Absätze', () => {
  assert.deepEqual(found([[1, 'Der Ser'], [1, 'ver'], [1, ' läuft, SERVER 2']], 'server'), ['Server', 'SERVER'])
  assert.deepEqual(found([[1, 'Ser'], [2, 'ver']], 'server'), [])
  assert.deepEqual(found([[1, 'ÄPFEL und äpfel']], 'Äpfel'), ['ÄPFEL', 'äpfel'])
  // Zeichen, die beim Umwandeln länger werden, verschieben die Treffer dahinter nicht
  assert.deepEqual(found([[1, 'İİİ Ziel']], 'ziel'), ['Ziel'])
})

test('Suchen: Sonderzeichen wörtlich, Leerzeichen und Umbrüche gleich, Grenzen der Stücke genau', () => {
  assert.deepEqual(found([[1, 'a.b axb (C:\\x) $1']], 'a.b'), ['a.b'])
  assert.deepEqual(found([[1, 'a.b axb (C:\\x) $1']], '(C:\\x) $1'), ['(C:\\x) $1'])
  assert.deepEqual(found([[1, 'zwei\n  Wörter']], 'zwei wörter'), ['zwei\n  Wörter'])
  assert.deepEqual(findHits([{ block: 1, text: 'ab' }, { block: 1, text: 'cd' }], 'ab'), [{ from: [0, 0], to: [0, 2] }])
  assert.deepEqual(findHits([{ block: 1, text: 'ab' }, { block: 1, text: 'cd' }], 'cd'), [{ from: [1, 0], to: [1, 2] }])
  assert.deepEqual(findHits([{ block: 1, text: '' }, { block: 1, text: 'ab' }], 'ab'), [{ from: [1, 0], to: [1, 2] }])
  assert.deepEqual([findHits([{ block: 1, text: 'x' }], ''), findHits([{ block: 1, text: ' ' }], ' ')], [[], []])
  assert.equal(findHits([{ block: 1, text: 'x'.repeat(5000) }], 'x').length, MAX_HITS)
})

test('Seitenleiste: wählen, auf- und zuklappen, zum übergeordneten Eintrag, öffnen und umbenennen', () => {
  const items = [
    { id: 'buch', level: 1, foldable: true, open: true },
    { id: 'abschnitt', level: 2, foldable: true, open: false },
    { id: 'seite', level: 2, foldable: false },
    { id: 'zweites', level: 1, foldable: true, open: true },
  ]
  const key = (k, id) => treeKey(k, items, items.findIndex((x) => x.id === id))
  assert.deepEqual([key('ArrowDown', 'buch'), key('ArrowUp', 'seite'), key('End', 'buch'), key('Home', 'seite')], [{ focus: 'abschnitt' }, { focus: 'abschnitt' }, { focus: 'zweites' }, { focus: 'buch' }])
  assert.deepEqual([key('ArrowUp', 'buch'), key('ArrowDown', 'zweites')], [{}, {}])
  assert.deepEqual([key('ArrowRight', 'buch'), key('ArrowRight', 'abschnitt'), key('ArrowRight', 'seite'), key('ArrowRight', 'zweites')], [{ focus: 'abschnitt' }, { toggle: 'abschnitt' }, {}, {}])
  assert.deepEqual([key('ArrowLeft', 'buch'), key('ArrowLeft', 'abschnitt'), key('ArrowLeft', 'seite')], [{ toggle: 'buch' }, { focus: 'buch' }, { focus: 'buch' }])
  assert.deepEqual([key('Enter', 'seite'), key(' ', 'seite'), key('F2', 'seite')], [{ open: 'seite' }, { open: 'seite' }, { rename: 'seite' }])
  assert.deepEqual([key('a', 'seite'), key('Enter', 'gibt es nicht')], [null, null])
})

test('Mehrere Punkte: nur echte Änderungen, andere Felder bleiben, leer entfernt den Wert', () => {
  const { fields } = lopConfig()
  assert.deepEqual(bulkFields(fields).map((f) => f.id), ['status', 'person', 'due'])
  assert.deepEqual(bulkFields([{ id: 'x', type: 'text' }]), [])
  const person = fields.find((f) => f.id === 'person')
  const rows = [{ id: 'a', props: { person: ['Anna'], nr: 1 } }, { id: 'b', props: { person: ['Ben'], nr: 2 } }, { id: 'c', props: null }]
  assert.deepEqual(bulkChanges(rows, person, ['Anna']), [{ id: 'b', fields: { props: { person: ['Anna'], nr: 2 } } }, { id: 'c', fields: { props: { person: ['Anna'] } } }])
  assert.deepEqual(bulkChanges(rows, person, undefined).map((c) => [c.id, c.fields.props.person]), [['a', null], ['b', null]])
})

test('Auswählen: einzeln, mit Umschalt der ganze Bereich in beide Richtungen, auch zum Abwählen', () => {
  const order = ['a', 'b', 'c', 'd']
  const ids = (...args) => [...pick(...args)].sort()
  assert.deepEqual(ids(new Set(), order, 'b'), ['b'])
  assert.deepEqual(ids(new Set(['b']), order, 'b'), [])
  assert.deepEqual(ids(new Set(['a']), order, 'c', { last: 'a', range: true }), ['a', 'b', 'c'])
  assert.deepEqual(ids(new Set(['d']), order, 'b', { last: 'd', range: true }), ['b', 'c', 'd'])
  assert.deepEqual(ids(new Set(order), order, 'c', { last: 'b', range: true }), ['a', 'd'])
  // Der zuletzt angeklickte Punkt ist nicht mehr zu sehen: nur der eine
  assert.deepEqual(ids(new Set(), order, 'c', { last: 'weg', range: true }), ['c'])
})

test('Nummern: mehrere auf einmal sind verschieden, je Liste eigene, ein neuerer Stand der Liste gilt', () => {
  const taken = new Map()
  assert.deepEqual([takeNumber(taken, 'x', 7), takeNumber(taken, 'x', 7), takeNumber(taken, 'y', 1), takeNumber(taken, 'x', 7)], [7, 8, 1, 9])
  assert.equal(takeNumber(taken, 'x', 20), 20)
})

test('Speichern: am selben Eintrag gewinnt immer die letzte Änderung, auch wenn die erste langsamer ist oder scheitert', async () => {
  const stored = {}
  const write = (id, value, ms, fail) => async () => {
    await new Promise((r) => setTimeout(r, ms))
    if (fail) throw new Error('voll')
    stored[id] = value
    return value
  }
  // So war es vorher: gleichzeitig gestartet, die ältere kommt zuletzt an
  await Promise.all([write('x', 'alt', 30)(), write('x', 'neu', 1)()])
  assert.equal(stored.x, 'alt')

  const inOrder = createInOrder()
  const all = [inOrder('x', write('x', 'alt', 30)), inOrder('x', write('x', 'kaputt', 5, true)), inOrder('x', write('x', 'neu', 1))]
  // Andere Einträge warten nicht darauf
  const began = Date.now()
  await inOrder('y', write('y', 'y', 1))
  assert.ok(Date.now() - began < 25)
  assert.equal(stored.x, 'alt') // noch vom ersten Versuch
  const results = await Promise.allSettled(all)
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'])
  assert.equal(results[1].reason.message, 'voll')
  assert.equal(stored.x, 'neu')
})

test('Neu laden: wartet auf eigenes Speichern, auch wenn währenddessen etwas dazukommt, aber nicht endlos', async () => {
  const inOrder = createInOrder()
  let stored = 'alt'
  const write = (value, ms) => inOrder('x', async () => {
    await new Promise((r) => setTimeout(r, ms))
    stored = value
  })
  write('neu', 20)
  assert.equal(await readSettled(inOrder, async () => stored), 'neu')
  // Kommt während des Lesens eine Änderung dazu, wird noch einmal gelesen
  let reads = 0
  const read = async () => {
    const value = stored
    if (++reads === 1) write('neuer', 5)
    return value
  }
  assert.deepEqual([await readSettled(inOrder, read), reads], ['neuer', 2])
  // Wird ununterbrochen gespeichert, ist nach fünf Versuchen Schluss
  reads = 0
  await readSettled(inOrder, async () => (reads++, write(String(reads), 0)))
  assert.equal(reads, 5)
  // Ein Fehler beim Speichern hält das Laden nicht auf
  inOrder('x', async () => { throw new Error('voll') }).catch(() => {})
  assert.ok(await readSettled(inOrder, async () => true))
})

test('Regeln beim gemeinsamen Ändern: höchstens eine Windows-Meldung', () => {
  assert.equal(oneMessage([]), null)
  assert.deepEqual(oneMessage([['Liste', 'Text']]), ['Liste', 'Text'])
  assert.deepEqual(oneMessage(Array(50).fill(['Liste', 'Text'])), ['Nexora', '50 Meldungen durch Regeln. Einzelheiten stehen im Verlauf der Punkte.'])
})
