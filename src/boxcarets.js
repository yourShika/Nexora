// Schreibmarken auf freien Seiten: jeder Kasten erfährt nur von denen, die in ihm stehen oder gerade noch standen.
// Jeder Kasten hat einen eigenen Editor. Die Bibliothek (y-tiptap) weckt sonst bei jeder Marke alle, jeder davon öffnet
// eine Transaktion, und bei jeder Transaktion prüfen wieder alle Editoren alle Texte: mit 390 Kästen stockte es
// fast eine Sekunde je Marke
import * as Y from 'yjs'

// Name des Textes (z. B. "box:<id>"), in dem die Marke steht. null: keine, oder ihr Text ist noch nicht da. Kommt er
// dann an, zeichnet der Editor dieses Kastens die Marken ohnehin neu
function textOf(doc, state) {
  if (!state?.cursor?.head) return null
  try {
    const at = Y.createRelativePositionFromJSON(state.cursor.head)
    let type = at.tname ? null : Y.createAbsolutePositionFromRelativePosition(at, doc)?.type
    if (at.tname) return at.tname
    while (type?._item) type = type._item.parent
    return type ? Y.findRootTypeKey(type) : null
  } catch {
    return null
  }
}

// Gibt of(text) zurück: ein awareness-Objekt für den Editor dieses Textes. Der Stand ist derselbe, nur die
// Benachrichtigungen sind gefiltert
export function createBoxCarets(doc, awareness) {
  const where = new Map() // Person (Verbindung) → Text, in dem ihre Marke steht
  const listeners = { change: new Map(), update: new Map() } // Text → Funktionen
  const handlers = {}
  for (const event of ['change', 'update']) {
    handlers[event] = ({ added, updated, removed }, origin) => {
      const texts = new Set()
      for (const client of [...added, ...updated, ...removed]) {
        if (client === doc.clientID) continue // die eigene Marke zeichnet niemand
        const before = where.get(client)
        const now = textOf(doc, awareness.getStates().get(client))
        if (before) texts.add(before)
        if (now) texts.add(now)
        // Erst nach dem letzten der beiden Ereignisse merken, sonst erführe das zweite nichts vom alten Ort
        if (event === 'update' || !listeners.update.size) now ? where.set(client, now) : where.delete(client)
      }
      for (const text of texts) for (const fn of [...(listeners[event].get(text) ?? [])]) fn({ added, updated, removed }, origin)
    }
  }
  function on(event, text, fn) {
    const map = listeners[event]
    if (!map.size) {
      awareness.on(event, handlers[event])
      // Wer schon da ist, soll beim ersten Weggehen nicht übersehen werden
      for (const [client, state] of awareness.getStates()) {
        const at = client !== doc.clientID && !where.has(client) && textOf(doc, state)
        if (at) where.set(client, at)
      }
    }
    if (!map.has(text)) map.set(text, new Set())
    map.get(text).add(fn)
  }
  function off(event, text, fn) {
    const map = listeners[event]
    map.get(text)?.delete(fn)
    if (!map.get(text)?.size) map.delete(text)
    if (!map.size) awareness.off(event, handlers[event])
    if (!listeners.change.size && !listeners.update.size) where.clear()
  }
  return (fragment) => {
    const text = Y.findRootTypeKey(fragment)
    return {
      doc,
      clientID: awareness.clientID,
      get states() { return awareness.states },
      getStates: () => awareness.getStates(),
      getLocalState: () => awareness.getLocalState(),
      setLocalState: (state) => awareness.setLocalState(state),
      setLocalStateField: (field, value) => awareness.setLocalStateField(field, value),
      on: (event, fn) => (listeners[event] ? on(event, text, fn) : awareness.on(event, fn)),
      off: (event, fn) => (listeners[event] ? off(event, text, fn) : awareness.off(event, fn)),
    }
  }
}
