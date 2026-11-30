// Zeichnungs-Block ohne Oberfläche (die liegt in Drawing.jsx): im Markdown eine unsichtbare Zeile
// "<!-- nexora:zeichnung h=… | Strich … -->". Jeder Strich ist ein eigener Knoten, damit Yjs gleichzeitige Striche zusammenführt.
// attrs.ink ist Altbestand: bis 0.61.0 standen dort alle Striche zusammen, so liegen sie noch in gemeinsamen Texten.
// Sie bleiben dort, bis sie jemand ändert. Zwei PCs, die sie gleichzeitig umwandeln, würden sie sonst verdoppeln
import { Node } from '@tiptap/core'
import { Fragment } from '@tiptap/pm/model'
import { diffLines } from './diff.js'
import { drawingLine, parseDrawing, parseStroke, strokeText } from './free.js'

export const DrawingStroke = Node.create({
  name: 'stroke',
  atom: true,
  selectable: false,
  addAttributes: () => ({ s: { default: '' } }),
  renderHTML: ({ node }) => ['span', { 'data-stroke': node.attrs.s }],
})

// Alle Striche eines Blocks als Objekte, aus dem Editor (Knoten) oder aus JSON
export function strokesOf({ attrs, content }) {
  const children = Array.isArray(content) ? content.map((c) => c.attrs.s) : (content?.content ?? []).map((c) => c.attrs.s)
  return [...(attrs.ink ?? []), ...children.map(parseStroke).filter(Boolean)]
}

const children = (ink) => ink.map((s) => ({ type: 'stroke', attrs: { s: strokeText(s) } }))

export const DrawingNode = Node.create({
  name: 'drawing',
  group: 'block',
  content: 'stroke*',
  atom: true,
  addAttributes: () => ({ h: { default: 240 }, ink: { default: [] } }),
  // Kopieren und Einfügen zwischen Seiten läuft über HTML
  parseHTML: () => [
    {
      tag: 'div[data-drawing]',
      getAttrs: (el) => {
        const d = parseDrawing(el.dataset.drawing)
        return d ? { h: d.h, ink: [] } : false
      },
      getContent: (el, schema) => Fragment.from(children(parseDrawing(el.dataset.drawing)?.ink ?? []).map((c) => schema.nodeFromJSON(c))),
    },
  ],
  renderHTML: ({ node }) => ['div', { 'data-drawing': drawingLine({ h: node.attrs.h, ink: strokesOf(node) }) }],
  markdownTokenName: 'drawing',
  markdownTokenizer: {
    name: 'drawing',
    level: 'block',
    start: (src) => src.indexOf('<!-- nexora:zeichnung '),
    tokenize(src) {
      const m = /^<!-- nexora:zeichnung [^\n]*-->(?:\n|$)/.exec(src)
      const d = m && parseDrawing(m[0])
      if (d) return { type: 'drawing', raw: m[0], height: d.h, ink: d.ink }
    },
  },
  parseMarkdown: (token, h) => h.createNode('drawing', { h: token.height, ink: [] }, children(token.ink)),
  renderMarkdown: (node) => drawingLine({ h: node.attrs.h, ink: strokesOf(node) }),
})

// Nur die geänderten Striche ersetzen, dann bleiben gleichzeitige Striche anderer erhalten. Gleiches am Anfang und Ende
// wird vorab übersprungen: ein neuer Strich ersetzt so auch in einer großen Zeichnung nie alles
export function changeStrokes(tr, pos, node, next) {
  // Altbestand steht immer vorn. Was davon wegfällt oder anders ist, verschwindet dort und kommt hinten neu dazu
  const texts = next.map(strokeText)
  const old = node.attrs.ink ?? []
  const kept = old.filter((x) => {
    const i = texts.indexOf(strokeText(x))
    if (i >= 0) texts.splice(i, 1)
    return i >= 0
  })
  const now = node.content.content.map((c) => c.attrs.s)
  const max = Math.min(now.length, texts.length)
  let start = 0
  while (start < max && now[start] === texts[start]) start++
  let end = 0
  while (end < max - start && now.at(-end - 1) === texts.at(-end - 1)) end++
  let at = pos + 1 + start
  const [a, b] = [now.slice(start, now.length - end), texts.slice(start, texts.length - end)]
  for (const part of a.length && b.length ? diffLines(a.join('\n'), b.join('\n')) : [...a.map(() => ({ type: 'del' })), ...b.map((text) => ({ type: 'add', text }))]) {
    if (part.type === 'same') at++
    else if (part.type === 'del') tr.delete(at, at + 1)
    else tr.insert(at++, node.type.schema.nodes.stroke.create({ s: part.text }))
  }
  if (kept.length !== old.length) tr.setNodeAttribute(pos, 'ink', kept)
  return tr
}
