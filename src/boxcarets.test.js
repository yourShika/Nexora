import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { createBoxCarets } from './boxcarets.js'

function setup(t, count = 3) {
  const doc = new Y.Doc()
  const awareness = new Awareness(doc)
  t.after(() => awareness.destroy())
  const texts = Array.from({ length: count }, (_, i) => {
    const text = doc.getXmlFragment(`box:${i}`)
    const p = new Y.XmlElement('paragraph')
    p.insert(0, [new Y.XmlText(`Kasten ${i}`)])
    text.insert(0, [p])
    return text
  })
  const of = createBoxCarets(doc, awareness)
  const calls = { change: [], update: [] }
  // Wie y-tiptap (change) und die Erweiterung für Schreibmarken (update)
  const boxes = texts.map((text, i) => {
    const own = of(text)
    const fns = { change: () => calls.change.push(i), update: () => calls.update.push(i) }
    const start = (e) => own.on(e, fns[e])
    const stop = (e) => own.off(e, fns[e])
    start('change')
    start('update')
    return { own, start, stop }
  })
  const at = (i, pos = 2) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(texts[i].get(0).get(0), pos)))
  // Wie showCarets in livetext.js: Stand setzen, dann beide Ereignisse
  const show = (client, cursor) => {
    const known = awareness.states.has(client)
    if (cursor === undefined) (awareness.states.delete(client), awareness.meta.delete(client))
    else awareness.states.set(client, { user: { name: 'Mia' }, cursor }), awareness.meta.set(client, { clock: 1, lastUpdated: Date.now() })
    const change = { added: known ? [] : [client], updated: known && cursor !== undefined ? [client] : [], removed: cursor === undefined ? [client] : [] }
    awareness.emit('change', [change, 'server'])
    awareness.emit('update', [change, 'server'])
  }
  const told = () => {
    const out = [calls.change, calls.update].map((l) => [...new Set(l.splice(0))].sort())
    assert.deepEqual(out[0], out[1]) // beide Ereignisse erreichen dieselben Kästen
    return out[0]
  }
  return { doc, awareness, texts, of, boxes, at, show, told }
}

test('Nur der Kasten mit der Marke erfährt davon, beim Wechsel der alte und der neue, beim Weggehen der letzte', (t) => {
  const { awareness, at, show, told, boxes } = setup(t)
  show(7, { anchor: at(0), head: at(0) })
  assert.deepEqual(told(), [0])
  show(7, { anchor: at(0, 4), head: at(0, 4) })
  assert.deepEqual(told(), [0])
  show(7, { anchor: at(2), head: at(2) })
  assert.deepEqual(told(), [0, 2])
  // Zwei Personen, die zweite nur mit Namen und ohne Marke
  show(8, null)
  assert.deepEqual(told(), [])
  show(8, { anchor: at(1), head: at(1) })
  assert.deepEqual(told(), [1])
  show(7, null)
  assert.deepEqual(told(), [2])
  show(8, undefined)
  assert.deepEqual(told(), [1])
  assert.equal(boxes[0].own.getStates(), awareness.getStates())
})

test('Die eigene Marke weckt keinen Kasten, kommt aber beim gemeinsamen Stand an', (t) => {
  const { awareness, at, told, boxes } = setup(t)
  let sent = 0
  awareness.on('change', () => sent++) // so erfährt livetext.js davon
  boxes[1].own.setLocalStateField('cursor', { anchor: at(1), head: at(1) })
  boxes[1].own.setLocalState({ ...boxes[0].own.getLocalState(), x: 1 })
  assert.deepEqual([told(), sent >= 2, awareness.getLocalState().x, !!awareness.getLocalState().cursor], [[], true, 1, true])
})

test('Kaputte oder noch unbekannte Stellen stören nicht; am Anfang eines Kastens, auch eines leeren, klappt es', (t) => {
  const { doc, awareness, of, texts, show, told } = setup(t)
  show(7, { anchor: {}, head: { item: { client: 999, clock: 5 } } })
  show(7, { anchor: 'x', head: 'x' })
  assert.deepEqual(told(), [])
  // Leerer Kasten: die Stelle nennt nur den Namen des Textes
  const empty = doc.getXmlFragment('box:leer')
  let woken = 0
  of(empty).on('change', () => woken++)
  const pos = JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(empty, 0)))
  show(7, { anchor: pos, head: pos })
  assert.equal(woken, 1)
  const start = JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(texts[1], 0)))
  show(7, { anchor: start, head: start })
  assert.deepEqual([told(), woken], [[1], 2])
})

test('Wer erst später dazukommt oder einen Kasten schließt: keine Marke bleibt hängen, kein Zuhörer bleibt übrig', (t) => {
  const { doc, awareness, texts, at, show, told, boxes } = setup(t)
  for (const b of boxes) (b.stop('change'), b.stop('update'))
  assert.equal(awareness._observers.size, 0)
  // Marke ist schon da, bevor ein Kasten zuhört: ihr Weggehen muss trotzdem ankommen
  show(7, { anchor: at(0), head: at(0) })
  boxes[0].start('change')
  boxes[0].start('update')
  show(7, undefined)
  assert.deepEqual(told(), [0])
  boxes[0].stop('change')
  show(7, { anchor: at(0), head: at(0) })
  boxes[0].stop('update')
  assert.equal(awareness._observers.size, 0)
  assert.equal(texts[0].doc, doc)
})
