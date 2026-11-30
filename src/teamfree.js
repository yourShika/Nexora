// Freie Seite als gemeinsamer Text (Yjs). Im Markdown bleibt alles wie in free.js, hier liegen Kästen und Striche einzeln,
// damit sich gleichzeitige Änderungen zusammenführen lassen:
// - Map "free": Kennzeichen { v: 1 }. Die Art einer Seite wechselt nie innerhalb eines gemeinsamen Textes, dann beginnt ein neuer
// - Map "boxes": Kennung → Map { p: [x, y], w, one, gone }. p ist ein Wert, sonst mischten sich x und y zweier Personen.
//   Der Text steht daneben im Fragment "box:<Kennung>". Diese Angaben werden nie entfernt: Text ohne sie wäre unsichtbar
// - gone: gelöscht ist ein Kasten nur, solange sein Text so ist wie beim Löschen. Hat gleichzeitig jemand darin geschrieben,
//   ist er mit dem ganzen Text wieder da. Leere Kästen gibt es wie bisher nicht (im Markdown)
// - Map "ink": Kennung → "Ebene|Strich". Eine Map, weil ein verschobener Strich sonst bei zwei Personen doppelt da wäre
// Wer ändert, gibt immer den Stand mit, von dem er ausging (base). Was seitdem von anderen dazukam, bleibt unberührt
import * as Y from 'yjs'
import { likeness } from './codecheck.js'
import { parseBoxes, parseInk, parseStroke, serializeBoxes, strokeText } from './free.js'

const KEEP = 90 * 864e5 // so lange bleibt der Text gelöschter Kästen, wie die früheren Fassungen

export const isFreeDoc = (doc) => doc.getMap('free').get('v') === 1
export const startFree = (doc) => doc.getMap('free').set('v', 1)
export const boxText = (doc, id) => doc.getXmlFragment(`box:${id}`)
// So liest parseBoxes den Text eines Kastens wieder
export const tidy = (md) => md.replace(/^\n+|\s+$/g, '')

// Prüfwert des Textes, unabhängig vom Markdown. Leere Absätze ergänzt der Editor selbst, sie zählen nicht
function mark(doc, id) {
  const text = boxText(doc, id).toString().replace(/<paragraph><\/paragraph>/g, '')
  let [a, b] = [0xdeadbeef, 0x41c6ce57]
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return `${text.length}:${(b >>> 0).toString(36)}${(a >>> 0).toString(36)}`
}

// ---------- Kästen ----------

// Leer ist ein Kasten auch mit leeren Absätzen. Der genaue Blick lohnt nur bei kurzem Text
export const isBlank = (doc, id) => {
  const text = boxText(doc, id)
  return !text.length || (text.length < 4 && !text.toString().replace(/<paragraph><\/paragraph>/g, ''))
}

// Alle nicht gelöschten Kästen, auch leere: { id, x, y, w, one? }. open: diese auch, wenn sie gelöscht sind
export function listBoxes(doc, open) {
  const out = []
  for (const [id, m] of doc.getMap('boxes')) {
    const gone = m.get('gone')
    if (gone && !open?.has(id) && gone.m === mark(doc, id)) continue
    const [x, y] = m.get('p') ?? [0, 20]
    const one = m.get('one')
    out.push({ id, x, y, w: m.get('w') ?? 440, ...(one && { one }) })
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1))
}

const place = ({ x, y }) => [Math.max(0, Math.round(x)), Math.max(0, Math.round(y))]

// Neuer Kasten. Mit fill(Fragment) bekommt er gleich Text; dann ist nur das Einblenden ein Schritt für Rückgängig (origin).
// Nähme Rückgängig auch die Angaben weg, wäre ein Text unsichtbar, den jemand anderes inzwischen dazugeschrieben hat
export function addBox(doc, box, { id = crypto.randomUUID(), fill, origin } = {}) {
  doc.transact(() => {
    const m = new Y.Map()
    m.set('p', place(box))
    m.set('w', Math.round(box.w))
    if (box.one) m.set('one', box.one)
    doc.getMap('boxes').set(id, m)
    fill?.(boxText(doc, id))
    if (fill && origin) m.set('gone', { m: mark(doc, id), at: new Date().toISOString() })
  }, fill && origin ? 'box' : origin)
  if (fill && origin) doc.transact(() => doc.getMap('boxes').get(id).delete('gone'), origin)
  return id
}

export function hideBox(doc, id) {
  doc.getMap('boxes').get(id)?.set('gone', { m: mark(doc, id), at: new Date().toISOString() })
}

// Nur das schreiben, was sich zwischen base und next geändert hat; Kästen, die in next fehlen, werden gelöscht.
// Neue Kästen legt addBox an, sie haben danach schon eine Kennung
export function changeBoxes(doc, base, next) {
  const before = new Map(base.map((b) => [b.id, b]))
  const keep = new Set(next.map((b) => b.id))
  for (const b of next) {
    const old = before.get(b.id)
    const m = doc.getMap('boxes').get(b.id)
    if (!old || !m) continue
    if (place(b).join() !== place(old).join()) m.set('p', place(b))
    if (Math.round(b.w) !== Math.round(old.w)) m.set('w', Math.round(b.w))
  }
  for (const id of before.keys()) if (!keep.has(id)) hideBox(doc, id)
}

// Längst Gelöschtes leeren, damit es nicht für immer im gemeinsamen Text steht
export function cleanBoxes(doc, time = Date.now()) {
  for (const [id, m] of doc.getMap('boxes')) {
    const gone = m.get('gone')
    const text = boxText(doc, id)
    if (text.length && gone && time - Date.parse(gone.at) > KEEP && gone.m === mark(doc, id)) text.delete(0, text.length)
  }
}

// ---------- Striche ----------

// Von unten nach oben: { id, level, ...Strich }
export function listInk(doc) {
  const out = []
  for (const [id, value] of doc.getMap('ink')) {
    const at = value.indexOf('|')
    const stroke = parseStroke(value.slice(at + 1))
    if (stroke) out.push({ id, level: Number(value.slice(0, at)) || 0, ...stroke })
  }
  return out.sort((a, b) => a.level - b.level || (a.id < b.id ? -1 : 1))
}

// Nur das schreiben, was sich zwischen base und next geändert hat. Eine fehlende, fremde oder doppelte Kennung (eingefügt,
// verdoppelt) heißt neuer Strich. Gibt next mit den Kennungen zurück
export function changeInk(doc, base, next, newId = () => crypto.randomUUID()) {
  const map = doc.getMap('ink')
  const before = new Map(base.map((s) => [s.id, s]))
  const used = new Set()
  let top = listInk(doc).reduce((max, s) => Math.max(max, s.level), 0)
  const out = next.map((s) => {
    const old = before.get(s.id)
    const text = strokeText(s)
    if (old && !used.has(s.id)) {
      used.add(s.id)
      // Gibt es ihn nicht mehr, hat ihn jemand anderes inzwischen gelöscht: er bleibt gelöscht
      if (text !== strokeText(old) && map.has(s.id)) map.set(s.id, `${old.level}|${text}`)
      return s
    }
    const id = newId()
    map.set(id, `${++top}|${text}`)
    return { ...s, id, level: top }
  })
  for (const id of before.keys()) if (!used.has(id)) map.delete(id)
  return out
}

// ---------- Ganze Seite ----------

// read(Fragment) → Markdown
export const readFree = (doc, read) => serializeBoxes(listBoxes(doc).map(({ id, ...b }) => ({ ...b, md: tidy(read(boxText(doc, id))) })), listInk(doc))

// Dieselbe Seite, jeder Kasten einmal durch den Editor gelesen und geschrieben
export const normalFree = (body, normal) => serializeBoxes(parseBoxes(body).map((b) => ({ ...b, md: tidy(normal(b.md)) })), parseInk(body))

// Ganze Seite übernehmen (Ausgangsstand, frühere Fassung, Änderung von außen). Vorhandene Kästen werden zugeordnet, damit
// Gleichzeitiges erhalten bleibt: gleicher Text, derselbe OneNote-Kasten, derselbe Ort, dann der ähnlichste Text
export function writeFree(doc, body, { read, write, ids }) {
  const want = parseBoxes(body).filter((b) => b.md.trim())
  const have = listBoxes(doc).map((b) => ({ ...b, md: tidy(read(boxText(doc, b.id))) })).filter((b) => b.md)
  const pair = new Map()
  const free = new Set(have)
  const match = (w, h) => (pair.set(w, h), free.delete(h))
  const take = (fits) => {
    for (const w of want) {
      const h = !pair.has(w) && [...free].find((x) => fits(w, x))
      if (h) match(w, h)
    }
  }
  const at = (w, h) => w.x === h.x && w.y === h.y
  take((w, h) => w.md === h.md && at(w, h))
  take((w, h) => w.md === h.md)
  take((w, h) => w.one && w.one === h.one)
  take(at)
  for (const w of want) {
    if (pair.has(w)) continue
    let best = null
    let score = 0.5
    for (const h of free) {
      const s = likeness(w.md, h.md)
      if (s >= score) [best, score] = [h, s]
    }
    if (best) match(w, best)
  }
  for (const [i, w] of want.entries()) {
    const h = pair.get(w)
    if (!h) {
      const id = addBox(doc, w, { id: ids?.(`b${i}`) })
      write(boxText(doc, id), w.md)
      continue
    }
    changeBoxes(doc, [h], [{ ...h, x: w.x, y: w.y, w: w.w }])
    if ((w.one ?? null) !== (h.one ?? null)) w.one ? doc.getMap('boxes').get(h.id).set('one', w.one) : doc.getMap('boxes').get(h.id).delete('one')
    if (w.md !== h.md) write(boxText(doc, h.id), w.md)
  }
  for (const h of free) hideBox(doc, h.id)

  // Striche über ihren Text zuordnen, danach muss die Reihenfolge stimmen
  const base = listInk(doc)
  const left = new Map()
  for (const s of base) left.set(strokeText(s), [...(left.get(strokeText(s)) ?? []), s])
  const next = parseInk(body).map((s) => left.get(strokeText(s))?.shift() ?? s)
  let n = 0
  let level = -Infinity
  for (const s of changeInk(doc, base, next, ids && (() => ids(`s${n++}`)))) {
    if (s.level <= level) doc.getMap('ink').set(s.id, `${(s.level = level + 1)}|${strokeText(s)}`)
    level = s.level
  }
}
