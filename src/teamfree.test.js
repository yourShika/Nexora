import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { CANVAS, parseBoxes, parseInk, serializeBoxes, strokeText } from './free.js'
import { addBox, boxText, changeBoxes, changeInk, cleanBoxes, hideBox, isFreeDoc, listBoxes, listInk } from './teamfree.js'
import { texts } from './testing.js'

const stroke = (n, c = 'text') => ({ t: 'pen', c, w: 2, p: [[n, 0], [n, 10]] })
const box = (x, y, md, rest) => ({ x, y, w: 400, md, ...rest })
const page = (boxes, ink = []) => serializeBoxes(boxes, ink)
const A = box(0, 20, '# Links\n\nErster Absatz')
const B = box(500, 20, 'Rechts steht etwas anderes')
const BASE = page([A, B], [stroke(1), stroke(2)])
const both = async (base, a, b) => {
  const { state } = await texts.seed(base)
  const [x, y] = [texts.edit(state, a), texts.edit(state, b)]
  const out = texts.body(texts.merge(x, y))
  assert.equal(texts.body(texts.merge(y, x, y)), out)
  assert.equal(texts.body(texts.edit(texts.merge(x, y), out)), out)
  return { body: out, boxes: parseBoxes(out), ink: parseInk(out).map(strokeText) }
}
// Zwei PCs mit offener Seite, sync() gleicht beide ab
async function pair(base = BASE) {
  const { state } = await texts.seed(base)
  const [a, b] = [texts.open(state), texts.open(state)]
  const sync = () => {
    const [x, y] = [texts.state(a), texts.state(b)]
    Y.applyUpdate(a, y)
    Y.applyUpdate(b, x)
    assert.equal(texts.read(a), texts.read(b))
    return texts.read(a)
  }
  const find = (doc, text) => listBoxes(doc).find((x) => boxText(doc, x.id).toString().includes(text))
  const type = (doc, id, text) => {
    const p = new Y.XmlElement('paragraph')
    p.insert(0, [new Y.XmlText(text)])
    boxText(doc, id).push([p])
  }
  return { a, b, sync, find, type }
}

test('Freie Seite: auf jedem PC derselbe Ausgangsstand, das Markdown bleibt genau gleich', async () => {
  const one = '{CE6A5CCC-6C5E-402D-BD45-D58ED7B8DD5A}{29}{B0}'
  for (const md of [CANVAS, BASE, page([{ ...A, one }]), page([], [stroke(1), stroke(1)]), page([box(5, 5, 'b'), box(5, 5, 'a'), ...Array.from({ length: 12 }, (_, i) => box(5, 5, `Kasten ${i}`))])]) {
    const [x, y] = [await texts.seed(md), await texts.seed(md)]
    assert.equal(x.seed, y.seed)
    assert.deepEqual(x.state, y.state)
    assert.equal(texts.body(x.state), md)
    assert.ok(texts.matches(x.state, md) && isFreeDoc(texts.open(x.state)))
    assert.deepEqual(texts.body(texts.edit(x.state, md)), md)
  }
  assert.ok(!texts.matches((await texts.seed(BASE)).state, page([A, B, box(0, 900, '```powershell\nx\n```')])))
})

test('Normale und freie Seite teilen sich nie einen gemeinsamen Text', async () => {
  const [free, flow] = [await texts.seed(CANVAS), await texts.seed('')]
  assert.notEqual(free.seed, flow.seed)
  assert.throws(() => texts.edit(free.state, 'normal'), /verschiedene/)
  assert.throws(() => texts.edit(flow.state, BASE), /verschiedene/)
  assert.equal(texts.matches(free.state, ''), false)
})

test('Gleichzeitig an verschiedenen und denselben Kästen, dazu Striche: alles bleibt', async () => {
  const r = await both(BASE,
    page([{ ...A, md: '# Links\n\nErster Absatz von Anna' }, { ...B, x: 700, y: 90 }, box(0, 600, 'Neu von Anna')], [stroke(1), stroke(2), stroke(10)]),
    page([{ ...A, md: '# Links\n\nBen: Erster Absatz' }, { ...B, md: 'Rechts steht etwas anderes von Ben' }, box(0, 700, 'Neu von Ben')], [stroke(2), stroke(20)]))
  assert.deepEqual(r.boxes.map((b) => [b.x, b.y, b.md]).sort(), [
    [0, 20, '# Links\n\nBen: Erster Absatz von Anna'], [0, 600, 'Neu von Anna'], [0, 700, 'Neu von Ben'], [700, 90, 'Rechts steht etwas anderes von Ben'],
  ])
  assert.deepEqual(r.ink.sort(), [stroke(2), stroke(10), stroke(20)].map(strokeText).sort())
})

test('Von außen geändert: Kästen werden zugeordnet statt ersetzt', async () => {
  const { state } = await texts.seed(BASE)
  const ids = (s) => listBoxes(texts.open(s)).map((b) => b.id).sort()
  const was = ids(state)
  for (const next of [
    page([{ ...A, x: 900, y: 900 }, B], [stroke(1), stroke(2)]), // verschoben
    page([{ ...A, x: B.x }, { ...B, x: A.x }]), // Plätze getauscht
    page([{ ...A, md: 'Völlig anders' }, B]), // gleicher Ort, anderer Text
    page([{ ...A, y: 300, md: '# Links\n\nErster Absatz, etwas länger' }, B]), // verschoben und geändert
  ]) {
    const s = texts.edit(state, next)
    assert.deepEqual([texts.body(s), ids(s)], [next, was])
  }
  // Striche in anderer Reihenfolge, einer dazwischen, einer weg
  for (const ink of [[stroke(2), stroke(1)], [stroke(1), stroke(9), stroke(2)], [stroke(2)], [], [stroke(1), stroke(1), stroke(2)]]) {
    assert.equal(texts.body(texts.edit(state, page([A, B], ink))), page([A, B], ink))
  }
})

test('Kasten gelöscht, während jemand darin schreibt: er ist mit dem ganzen Text wieder da', async () => {
  const { a, b, sync, find, type } = await pair()
  const id = find(a, 'Rechts').id
  hideBox(a, id)
  assert.ok(!texts.read(a).includes('Rechts'))
  type(b, id, 'Bens Nachtrag')
  const body = sync()
  assert.ok(body.includes('Rechts steht etwas anderes') && body.includes('Bens Nachtrag'), body)
  // Ohne gleichzeitige Änderung bleibt er gelöscht, auch wenn der andere ihn verschiebt oder der Editor eine leere Zeile ergänzt
  hideBox(a, id)
  changeBoxes(b, [{ id, x: 500, y: 20, w: 400 }], [{ id, x: 5, y: 5, w: 400 }])
  boxText(b, id).push([new Y.XmlElement('paragraph')])
  assert.ok(!sync().includes('Rechts'))
  // Beide löschen, ohne etwas zu ändern
  const left = find(a, 'Links').id
  hideBox(a, left)
  hideBox(b, left)
  assert.deepEqual(parseBoxes(sync()), [])
})

test('Wer mit einem älteren Stand arbeitet, nimmt anderen nichts weg', async () => {
  const { a, b, sync } = await pair()
  // Anna zieht schon an einem Strich und einem Kasten (Stand base), währenddessen kommt etwas von Ben dazu
  const ink = listInk(a)
  const boxes = listBoxes(a)
  changeInk(b, listInk(b), [...listInk(b), stroke(50)])
  addBox(b, box(0, 800, ''), { fill: (t) => t.insert(0, [new Y.XmlText('von Ben')].map((x) => { const p = new Y.XmlElement('paragraph'); p.insert(0, [x]); return p })) })
  sync()
  changeInk(a, ink, [{ ...ink[0], c: '#ff0000' }, ink[1], stroke(60)])
  changeBoxes(a, boxes, [{ ...boxes[0], x: 33 }, boxes[1]])
  const body = sync()
  const texts_ = parseInk(body).map(strokeText)
  assert.deepEqual(texts_.sort(), [stroke(1, '#ff0000'), stroke(2), stroke(50), stroke(60)].map(strokeText).sort())
  assert.ok(body.includes('von Ben') && body.includes('x=33'))
  // Inzwischen gelöschte Striche kommen durch eigenes Verschieben nicht zurück
  const old = listInk(a)
  changeInk(b, listInk(b), [])
  sync()
  changeInk(a, old, old.map((s) => ({ ...s, w: 9 })))
  assert.equal(parseInk(sync()).length, 0)
})

test('Derselbe Strich von zweien verschoben ist danach nur einmal da, eingefügte bekommen eine eigene Kennung', async () => {
  const { a, b, sync } = await pair()
  const move = (doc, n) => changeInk(doc, listInk(doc), listInk(doc).map((s, i) => (i ? s : { ...s, p: [[n, n], [n, n + 5]] })))
  move(a, 100)
  move(b, 200)
  assert.equal(parseInk(sync()).length, 2)
  const now = listInk(a)
  const out = changeInk(a, now, [...now, now[0], { ...now[1], id: 'fremd' }])
  assert.equal(new Set(out.map((s) => s.id)).size, 4)
  assert.equal(parseInk(sync()).length, 4)
  assert.deepEqual(listInk(a).map((s) => s.id), out.map((s) => s.id)) // Ebenen wie angelegt
})

test('Rückgängig: nur eigene Schritte, ein eingefügter Kasten wird nur ausgeblendet und fremder Text darin bleibt', async () => {
  const { a, b, sync, type } = await pair()
  const me = {}
  const undo = new Y.UndoManager([a.getMap('boxes'), a.getMap('ink')], { trackedOrigins: new Set([me]), captureTimeout: 0 })
  const paragraph = (text) => (t) => {
    const p = new Y.XmlElement('paragraph')
    p.insert(0, [new Y.XmlText(text)])
    t.insert(0, [p])
  }
  const id = addBox(a, box(0, 500, ''), { fill: paragraph('Eingefügt'), origin: me })
  assert.ok(texts.read(a).includes('Eingefügt'))
  undo.undo()
  assert.ok(!texts.read(a).includes('Eingefügt'))
  undo.redo()
  sync()
  type(b, id, 'Ben schreibt mit')
  sync()
  undo.undo()
  const body = sync()
  assert.ok(body.includes('Eingefügt') && body.includes('Ben schreibt mit'))

  a.transact(() => changeInk(a, listInk(a), [...listInk(a), stroke(70)]), me)
  changeInk(b, listInk(b), [...listInk(b), stroke(80)])
  sync()
  undo.undo()
  const ink = parseInk(sync()).map(strokeText)
  assert.ok(!ink.includes(strokeText(stroke(70))) && ink.includes(strokeText(stroke(80))))
})

test('Text längst gelöschter Kästen wird nach 90 Tagen geleert, sichtbarer nie', async () => {
  const { a, find } = await pair()
  const id = find(a, 'Rechts').id
  hideBox(a, id)
  cleanBoxes(a, Date.now() + 89 * 864e5)
  assert.ok(boxText(a, id).length)
  const body = texts.read(a)
  cleanBoxes(a, Date.now() + 91 * 864e5)
  assert.equal(boxText(a, id).length, 0)
  assert.equal(texts.read(a), body)
})

test('Zufallstest: drei PCs ändern Kästen und Striche, danach ist überall dasselbe und kein Text fehlt', async () => {
  let seedNumber = 7
  const rnd = (n) => ((seedNumber = (seedNumber * 1103515245 + 12345) % 2147483648) >> 8) % n
  for (let round = 0; round < 30; round++) {
    const { state } = await texts.seed(BASE)
    let states = [state, state, state]
    const written = []
    for (let step = 0; step < 12; step++) {
      const who = rnd(3)
      const body = texts.body(states[who])
      const boxes = parseBoxes(body)
      let ink = parseInk(body)
      const word = `w${round}x${step}`
      const kind = rnd(5)
      if (kind === 0) (boxes.push(box(rnd(900), 20 + rnd(900), word)), written.push(word))
      else if (kind === 1 && boxes.length) ((boxes[rnd(boxes.length)].md += `\n\n${word}`), written.push(word))
      else if (kind === 2 && boxes.length) Object.assign(boxes[rnd(boxes.length)], { x: rnd(900), y: 20 + rnd(900) })
      else if (kind === 3) ink = [...ink, stroke(1000 + round * 20 + step)]
      else ink = ink.slice(rnd(2))
      states[who] = texts.edit(states[who], page(boxes, ink))
      if (!rnd(3)) states[(who + 1) % 3] = texts.merge(states[(who + 1) % 3], states[who])
    }
    const all = [[0, 1, 2], [2, 1, 0], [1, 2, 0]].map((order) => texts.body(texts.merge(...order.map((i) => states[i]))))
    assert.equal(all[0], all[1])
    assert.equal(all[0], all[2])
    for (const word of written) assert.equal(all[0].split(new RegExp(`${word}\\b`)).length, 2, `${word} in Runde ${round}\n${all[0]}`)
  }
})
