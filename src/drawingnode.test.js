import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@tiptap/pm/state'
import { Node } from '@tiptap/pm/model'
import * as Y from 'yjs'
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap'
import { changeStrokes, mergeStrokes, strokesOf, withIds } from './drawingnode.js'
import { drawingLine, strokeText } from './free.js'
import { codec, texts } from './testing.js'

const stroke = (n, c = 'text') => ({ t: 'pen', c, w: 2, p: [[n, 0], [n, 10]] })
const line = (...ink) => drawingLine({ h: 200, ink })
const md = (...ink) => `Oben\n\n${line(...ink)}\n\nUnten`
const inkOf = (text) => /<!-- nexora:zeichnung.*-->/.exec(text)[0]

test('Markdown bleibt genau gleich, jeder Strich ist ein eigener Knoten', () => {
  const json = codec.parse(md(stroke(1), stroke(2)))
  const node = json.content.find((n) => n.type === 'drawing')
  assert.deepEqual([node.attrs.ink, node.content.map((c) => c.type)], [[], ['stroke', 'stroke']])
  assert.equal(codec.serialize(json), md(stroke(1), stroke(2)))
  assert.equal(codec.serialize(codec.parse(md())), md())
  Node.fromJSON(codec.schema, json).check()
})

test('Gleichzeitig gezeichnet, radiert und in der Höhe geändert: alles bleibt', async () => {
  const base = md(stroke(1), stroke(2), stroke(3))
  const { state } = await texts.seed(base)
  const a = texts.edit(state, md(stroke(1), stroke(2), stroke(3), stroke(10)))
  const b = texts.edit(state, md(stroke(2), stroke(3), stroke(20), stroke(21)))
  const c = texts.edit(state, base.replace('h=200', 'h=300'))
  const out = texts.body(texts.merge(a, b, c))
  assert.equal(texts.body(texts.merge(c, b, a)), out)
  assert.match(out, /h=300/)
  for (const n of [2, 3, 10, 20, 21]) assert.equal(out.split(strokeText(stroke(n))).length, 2, `${n}\n${out}`)
  assert.ok(!out.includes(strokeText(stroke(1))))
  // Beide beginnen in derselben leeren Zeichnung
  const empty = await texts.seed(md())
  const both = texts.body(texts.merge(texts.edit(empty.state, md(stroke(5))), texts.edit(empty.state, md(stroke(6)))))
  for (const n of [5, 6]) assert.equal(both.split(strokeText(stroke(n))).length, 2, both)
  assert.equal(both.split('nexora:zeichnung').length, 2)
})

// Gemeinsamer Text, wie ihn 0.58.0 bis 0.61.0 gespeichert haben: alle Striche zusammen im Attribut
function legacy(...ink) {
  const doc = new Y.Doc()
  const json = codec.parse(md())
  json.content.find((n) => n.type === 'drawing').attrs.ink = ink
  doc.transact(() => updateYFragment(doc, doc.getXmlFragment('default'), Node.fromJSON(codec.schema, json), { mapping: new Map(), isOMark: new Map() }))
  return Y.encodeStateAsUpdate(doc)
}

test('Striche aus älteren Versionen bleiben erhalten und verdoppeln sich nie', () => {
  const state = legacy(stroke(1), stroke(2))
  assert.equal(inkOf(texts.body(state)), line(stroke(1), stroke(2)))
  // Beide ändern nur den Text daneben: die Zeichnung bleibt, wie sie ist
  const [a, b] = ['Oben A', 'Oben B'].map((t) => texts.edit(state, texts.body(state).replace('Oben', t)))
  assert.equal(inkOf(texts.body(texts.merge(a, b))), line(stroke(1), stroke(2)))
  assert.ok(texts.matches(state, md(stroke(1), stroke(2))))
})

test('Im Editor wird nur geändert, was anders ist, auch bei Altbestand und großen Zeichnungen', () => {
  const run = (old, kids, next) => {
    const json = { type: 'doc', content: [{ type: 'drawing', attrs: { h: 200, ink: old }, content: kids.map((s) => ({ type: 'stroke', attrs: { s: strokeText(s) } })) }] }
    const state = EditorState.create({ doc: Node.fromJSON(codec.schema, json) })
    const tr = changeStrokes(state.tr, 0, state.doc.firstChild, next)
    tr.doc.check()
    return { steps: tr.steps.length, node: tr.doc.firstChild, ink: strokesOf(tr.doc.firstChild).map(strokeText) }
  }
  const S = Array.from({ length: 6 }, (_, i) => stroke(i))
  for (const [old, kids, next, steps] of [
    [[], [], [S[0]], 1], [[], [S[0], S[1]], [S[0], S[1]], 0], [[], [S[0], S[1], S[2]], [S[0], S[2]], 1], [[], [S[0], S[1]], [], 2],
    [[], [S[0], S[1], S[2]], [S[0], stroke(1, '#ff0000'), S[2]], 2], // umgefärbt: bleibt an seinem Platz
    [[S[0], S[1]], [S[2]], [S[0], S[1], S[2], S[3]], 1], // Altbestand bleibt unberührt
    [[], [S[0], S[0]], [S[0]], 1],
  ]) {
    const r = run(old, kids, next)
    assert.deepEqual([r.ink, r.steps], [next.map(strokeText), steps])
  }
  // Aus dem Altbestand radiert: nur dort entfernt
  const r = run([S[0], S[1]], [S[2]], [S[1], S[2]])
  assert.deepEqual([r.ink, r.node.attrs.ink.length, r.node.childCount], [[S[1], S[2]].map(strokeText), 1, 1])
  // Ein neuer Strich in einer sehr großen Zeichnung ist genau eine Änderung
  const many = Array.from({ length: 3000 }, (_, i) => stroke(i))
  assert.equal(run([], many, [...many, stroke(5000)]).steps, 1)
})

test('Während man zieht oder radiert, ändern andere etwas: nur die eigene Änderung kommt dazu', () => {
  const S = Array.from({ length: 6 }, (_, i) => stroke(i))
  const base = withIds([S[0], S[1], S[2], S[2]])
  assert.equal(new Set(base.map((s) => s.id)).size, 4)
  const merge = (current, next) => mergeStrokes(current, base, next).map(strokeText)
  const red = stroke(1, '#ff0000')
  // Andere haben S3 gezeichnet und S0 gelöscht
  const now = [S[1], S[2], S[2], S[3]]
  assert.deepEqual(merge(now, [...base, S[4]]), [S[1], S[2], S[2], S[3], S[4]].map(strokeText))
  assert.deepEqual(merge(now, [base[0], { ...base[1], c: '#ff0000' }, base[2], base[3]]), [red, S[2], S[2], S[3]].map(strokeText))
  assert.deepEqual(merge(now, base.slice(0, 3)), [S[1], S[2], S[3]].map(strokeText)) // einer von zwei gleichen
  assert.deepEqual(merge(now, [{ ...base[0], w: 9 }, ...base.slice(1)]), now.map(strokeText)) // gelöscht bleibt gelöscht
  assert.deepEqual(merge(now, []), [strokeText(S[3])])
  assert.deepEqual(merge(now, [...base, base[1]]), [...now, S[1]].map(strokeText)) // verdoppelt
})
