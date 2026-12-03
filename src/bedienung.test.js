import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withIds } from './assigned.js'
import { bulkChanges, bulkFields, markKey, oneMessage, pick } from './bulk.js'
import { lopConfig, typedValue } from './fields.js'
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
  assert.deepEqual(bulkFields(fields).map((f) => f.id), ['status', 'prio', 'due', 'person', 'followup', 'tags', 'repeat'])
  // Der Status zuerst, Nummer und Abhängigkeiten nie
  assert.deepEqual(bulkFields([{ id: 'x', type: 'text' }, { id: 'a', type: 'deps' }, { id: 's', type: 'status' }, { id: 'n', type: 'nr' }]).map((f) => f.id), ['s', 'x'])
  const person = fields.find((f) => f.id === 'person')
  const rows = [{ id: 'a', props: { person: ['Anna'], nr: 1 } }, { id: 'b', props: { person: ['Ben'], nr: 2 } }, { id: 'c', props: null }]
  assert.deepEqual(bulkChanges(rows, person, ['Anna']), [{ id: 'b', fields: { props: { person: ['Anna'], nr: 2 } } }, { id: 'c', fields: { props: { person: ['Anna'] } } }])
  assert.deepEqual(bulkChanges(rows, person, undefined).map((c) => [c.id, c.fields.props.person]), [['a', null], ['b', null]])
})

test('Mehrere Werte ergänzen, entfernen, ersetzen: nichts doppelt, andere Werte bleiben, Unverändertes wird nicht gespeichert', () => {
  const run = (field, values, value, mode) => Object.fromEntries(bulkChanges(values.map((v, i) => ({ id: i, props: { x: v } })), { id: 'x', ...field }, value, mode).map((c) => [c.id, c.fields.props.x]))
  const tags = [['a'], ['a', 'b'], null, ['c']]
  assert.deepEqual(run({ type: 'multi' }, tags, ['b', 'A'], 'add'), { 0: ['a', 'b', 'A'], 1: ['a', 'b', 'A'], 2: ['b', 'A'], 3: ['c', 'b', 'A'] })
  assert.deepEqual(run({ type: 'multi' }, tags, ['a'], 'remove'), { 0: null, 1: ['b'] })
  assert.deepEqual(run({ type: 'multi' }, tags, ['a'], 'set'), { 1: ['a'], 2: ['a'], 3: ['a'] })
  assert.deepEqual([run({ type: 'multi' }, tags, null, 'add'), run({ type: 'multi' }, tags, null, 'remove')], [{}, {}])
  // Personen: alte Form mit einem Namen, Groß und Klein egal, die vorhandene Schreibweise bleibt
  const people = ['Anna', ['Ben', 'anna'], null]
  assert.deepEqual(run({ type: 'person' }, people, ['ANNA'], 'add'), { 2: ['ANNA'] })
  assert.deepEqual(run({ type: 'person' }, people, ['Ben'], 'add'), { 0: ['Anna', 'Ben'], 2: ['Ben'] })
  assert.deepEqual(run({ type: 'person' }, people, ['Anna'], 'remove'), { 0: null, 1: ['Ben'] })
  // Beim Speichern (linkPeople) bleibt das Konto der vorhandenen Person, die neue bekommt ihres
  const before = { person: ['Anna'], personIds: { Anna: 'a1' } }
  const link = (value, mode) => withIds(bulkChanges([{ id: 'r', props: before }], { id: 'person', type: 'person' }, value, mode)[0].fields.props, before, [{ id: 'm1', label: 'Mia' }])
  assert.deepEqual(link(['Mia'], 'add'), { person: ['Anna', 'Mia'], personIds: { Anna: 'a1', Mia: 'm1' } })
  assert.equal(link(['Anna'], 'remove').personIds, undefined)
  // Bei allen anderen Feldern zählt der Modus nicht
  assert.deepEqual(run({ type: 'select' }, ['p1', 'p2'], 'p2', 'add'), { 0: 'p2' })
  assert.deepEqual(run({ type: 'checkbox' }, [true, false, null], null), { 0: false })
  assert.deepEqual(run({ type: 'checkbox' }, [true, false, null], true), { 1: true, 2: true })
})

test('Getipptes in Text- und Zahlfeldern: leer ist null, keine Zahl ist ungültig und löscht nichts', () => {
  const n = { type: 'number' }
  assert.deepEqual(['1,5', ' 0 ', '', '  ', '-', 'abc', 'Infinity', '1.000,5'].map((t) => typedValue(n, t)), [1.5, 0, null, null, undefined, undefined, undefined, undefined])
  assert.deepEqual([' abc ', '  '].map((t) => typedValue({ type: 'text' }, t)), ['abc', null])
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

test('Auswahl per Tastatur: Esc hebt auf, Strg+A wählt alles, aber nie beim Tippen, in Menüs oder anderswo', () => {
  // Ziel nachgebaut: closest prüft hier nur, ob der Selektor die Art des Elements nennt
  const at = (kind) => ({ closest: (sel) => (kind && sel.includes(kind) ? {} : null) })
  const key = (key, extra = {}, target = at(null)) => ({ key, target, defaultPrevented: false, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra })
  const ok = { inside: true, count: 3, any: true }
  assert.equal(markKey(key('Escape'), ok), 'clear')
  assert.equal(markKey(key('a', { ctrlKey: true }), ok), 'all')
  assert.equal(markKey(key('A', { metaKey: true }), ok), 'all')
  assert.equal(markKey(key('Escape'), { ...ok, any: false }), null) // nichts ausgewählt: Esc bleibt für den Fokus-Modus
  assert.equal(markKey(key('a', { ctrlKey: true }), { ...ok, count: 0 }), null)
  assert.equal(markKey(key('a', { ctrlKey: true }), { ...ok, inside: false }), null)
  assert.equal(markKey(key('a'), ok), null)
  assert.equal(markKey(key('a', { ctrlKey: true, shiftKey: true }), ok), null)
  assert.equal(markKey(key('Escape', { altKey: true }), ok), null)
  assert.equal(markKey(key('Escape', { defaultPrevented: true }), ok), null)
  for (const kind of ['textarea', 'contenteditable', 'role=dialog', 'role=menu', 'select']) assert.equal(markKey(key('a', { ctrlKey: true }, at(kind)), ok), null, kind)
  assert.equal(markKey(key('Escape', {}, at('input:not')), ok), null)
})
