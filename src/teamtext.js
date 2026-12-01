// Gemeinsame Texte (Yjs): aus Markdown einen Text machen, Änderungen zusammenführen und wieder Markdown daraus machen.
// Der Ausgangsstand entsteht auf jedem PC aus demselben Markdown Byte für Byte gleich (feste Herkunft START). Nur so lassen
// sich Änderungen zusammenführen, die zwei PCs ohne Verbindung begonnen haben. Passt sein Prüfwert (seed) nicht, wird nicht
// zusammengeführt, sonst stünde der Text doppelt da.
// Ändern sich die Bausteine des Editors (Editor.jsx, extensions), SYNC in server/notebooks.js und teamsync.js erhöhen:
// Yjs entfernt Bausteine, die eine ältere App nicht kennt.
// Ohne Tauri und React, damit die Tests es mit dem echten Server prüfen können
import * as Y from 'yjs'
import { initProseMirrorDoc, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap'
import { Fragment, Mark, Node } from '@tiptap/pm/model'
import { diffLines } from './diff.js'
import { isFree, searchText } from './free.js'
import { codeBlocks } from './runner.js'
import { cleanBoxes, isFreeDoc, normalFree, readFree, startFree, writeFree } from './teamfree.js'

export const FIELD = 'default' // wie in @tiptap/extension-collaboration
export const REMOTE = 'remote' // Herkunft von Änderungen, die schon auf dem Server sind
const START = 1
const MAX = 400_000 // sehr lange Seiten bleiben beim einfachen Abgleich, sonst ruckelt das Tippen

// Seiten und Listenpunkte, freie Seiten auch (siehe teamfree.js). Nur sehr große werden weiter nacheinander bearbeitet
export const canShare = (kind, body) => ['page', 'row'].includes(kind) && body.length <= MAX

export function toB64(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(out)
}
export const fromB64 = (text) => Uint8Array.from(atob(text ?? ''), (c) => c.charCodeAt(0))

// Yjs wirft beim Öffnen alles weg, was nicht zu den Regeln des Editors passt. Der Markdown-Leser erzeugt aber auch das:
// ein Bild steht bei ihm im Absatz, obwohl es ein eigener Block ist. Solche Blöcke vorher herauslösen.
// Gibt die Stücke zurück, aus denen node dann besteht
function lift(node) {
  // Dieselbe Auszeichnung doppelt (kursiv in kursiv) lassen die Regeln auch nicht zu
  if (node.isText || node.isLeaf) return [node.mark(node.marks.reduce((set, m) => m.addToSet(set), Mark.none))]
  const content = kids(node).flatMap(lift)
  if (!node.isTextblock || content.every((c) => c.isInline)) return [node.copy(Fragment.from(content))]
  const out = []
  let run = []
  const flush = () => {
    // Der Zeilenumbruch zwischen Bild und Bildunterschrift gehört nicht mehr zum Text
    if (run[0]?.isText) run[0] = run[0].text.trimStart() ? run[0].type.schema.text(run[0].text.trimStart(), run[0].marks) : null
    const last = run.length - 1
    if (run[last]?.isText) run[last] = run[last].text.trimEnd() ? run[last].type.schema.text(run[last].text.trimEnd(), run[last].marks) : null
    run = run.filter(Boolean)
    if (run.length) out.push(node.copy(Fragment.from(run)))
    run = []
  }
  for (const c of content) c.isInline ? run.push(c) : (flush(), out.push(c))
  flush()
  return out
}

// Blöcke mit gleichem Markdown aus dem vorhandenen Stand übernehmen, auch wenn sie neu gelesen anders aufgebaut sind: Leerzeichen
// am Rand von Code, Altbestand einer Zeichnung (siehe drawingnode.js). Sonst würden sie neu geschrieben, und machen das zwei PCs
// gleichzeitig, stünden sie doppelt da
function keepSame(node, old, markdown) {
  const block = (n) => n.isTextblock || n.type.name === 'drawing'
  const id = (n) => JSON.stringify(n.toJSON())
  const key = (n) => `${n.type.name} ${markdown(n)}`
  const blocks = (tree) => {
    const out = new Map()
    tree.descendants((n) => (block(n) ? (out.set(id(n), n), false) : true))
    return out
  }
  const [now, next] = [blocks(old), blocks(node)]
  const known = new Map()
  for (const [i, n] of now) if (!next.has(i)) known.set(key(n), n)
  if (!known.size) return node
  const swap = (n) => (block(n) ? (now.has(id(n)) ? n : known.get(key(n)) ?? n) : n.isLeaf ? n : n.copy(Fragment.from(kids(n).map(swap))))
  return swap(node)
}

const kids = (node) => Array.from({ length: node.childCount }, (_, i) => node.child(i))
// Ist b die geänderte Fassung von a (und nicht etwas Neues an seiner Stelle)?
function alike(a, b) {
  if (a.type !== b.type) return false
  if (a.type.name === 'drawing') return true // auch eine noch leere
  if (!a.isTextblock) return a.childCount > 0 && kids(a).some((x) => kids(b).some((y) => x.eq(y) || (x.childCount < 4 && alike(x, y))))
  const [x, y] = [a.textContent, b.textContent]
  const max = Math.min(x.length, y.length)
  let start = 0
  while (start < max && x[start] === y[start]) start++
  let end = 0
  while (end < max - start && x.at(-end - 1) === y.at(-end - 1)) end++
  return start + end >= max * 0.7
}

// Zwischenstände von a nach b, die sich jeweils nur an einer Stelle unterscheiden. In einem Schritt würde updateYFragment
// den Inhalt eines Absatzes in einen anderen schreiben; löscht den gleichzeitig jemand, wäre er mit weg
// shortcut: innerhalb eines Absatzes gilt alles zwischen der ersten und letzten Änderung als ersetzt, wortweise lohnt erst bei Bedarf
function* stages(a, b) {
  if (a.eq(b)) return
  if (a.isTextblock || a.isLeaf || a.type !== b.type || !a.childCount || !b.childCount) return yield b
  const key = (n) => JSON.stringify(n.toJSON())
  const list = kids(a)
  const target = kids(b)
  const hunks = []
  let [i, j] = [0, 0]
  let open = null
  for (const part of diffLines(list.map(key).join('\n'), target.map(key).join('\n'))) {
    if (part.type === 'same') ((open = null), i++, j++)
    else {
      if (!open) hunks.push((open = { at: i, old: 0, from: j, add: 0 }))
      part.type === 'del' ? (open.old++, i++) : (open.add++, j++)
    }
  }
  const step = () => a.type.create(a.attrs, Fragment.from(list), a.marks)
  for (const h of hunks.reverse()) {
    const next = target.slice(h.from, h.from + h.add)
    if (h.old === h.add && next.every((n, k) => alike(list[h.at + k], n))) {
      for (const [k, n] of next.entries()) for (const s of stages(list[h.at + k], n)) (list[h.at + k] = s), (yield step())
    } else {
      // Erst einfügen, dann löschen: so ist dazwischen nie etwas leer
      if (next.length) (list.splice(h.at + h.old, 0, ...next), yield step())
      if (h.old) (list.splice(h.at, h.old), yield step())
    }
  }
  if (!a.sameMarkup(b)) yield b
}

// codec: { schema, parse(markdown) → JSON, serialize(JSON) → markdown } des Editors
export function createTexts(codec) {
  const parse = (md) => codec.parse(md)
  const serialize = (json) => codec.serialize(json)
  const open = (...states) => {
    const doc = new Y.Doc()
    doc.transact(() => states.forEach((s) => s.length && Y.applyUpdate(doc, s)), REMOTE)
    return doc
  }
  const root = (text) => yXmlFragmentToProseMirrorRootNode(text, codec.schema)
  // Wirft, wenn sich das Markdown nicht nach den Regeln des Editors darstellen lässt
  const toNode = (md) => {
    const [node] = lift(Node.fromJSON(codec.schema, parse(md)))
    if (node.childCount) node.check() // ganz leer ist erlaubt
    return node
  }
  // Ein Text: die ganze normale Seite oder ein Kasten einer freien Seite
  const readText = (text) => serialize(root(text).toJSON())
  const writeText = (text, md) => {
    const plain = toNode(md)
    // Mit der Zuordnung von old erkennt updateYFragment Unverändertes auch dann, wenn davor etwas dazukommt oder wegfällt
    const { doc: old, meta } = initProseMirrorDoc(text, codec.schema)
    const put = (node) => updateYFragment(text.doc, text, node, meta)
    if (text.length) {
      const kept = keepSame(plain, old, (n) => serialize({ type: 'doc', content: [n.toJSON()] }))
      const target = serialize(kept.toJSON()) === serialize(plain.toJSON()) ? kept : plain
      for (const stage of stages(old, target)) put(stage)
      put(target)
    } else put(plain)
  }
  const normalText = (md) => serialize(toNode(md).toJSON())
  const normal = (md) => (isFree(md) ? normalFree(md, normalText) : normalText(md))
  const read = (doc) => (isFreeDoc(doc) ? readFree(doc, readText) : readText(doc.getXmlFragment(FIELD)))
  const put = (doc, md, origin, ids) => {
    const want = normal(md) // wirft vor der ersten Änderung, wenn es nicht geht
    doc.transact(() => {
      if (!isFree(md)) return writeText(doc.getXmlFragment(FIELD), md)
      cleanBoxes(doc)
      writeFree(doc, md, { read: readText, write: writeText, ids })
    }, origin)
    // Lieber kein gemeinsamer Text als einer, in dem etwas fehlt
    if (read(doc) !== want) throw new Error('Dieser Text lässt sich nicht verlustfrei gemeinsam bearbeiten')
  }
  const write = (doc, md, origin) => {
    if (isFreeDoc(doc) !== isFree(md)) throw new Error('Freie und normale Seiten haben verschiedene gemeinsame Texte')
    put(doc, md, origin)
  }
  const state = (doc) => Y.encodeStateAsUpdate(doc)

  return {
    open, read, write, state, readText, writeText,
    async seed(md) {
      const doc = new Y.Doc()
      doc.clientID = START
      if (isFree(md)) startFree(doc)
      put(doc, md, null, (name) => name)
      // Beim Herauslösen (lift) dürfen nur Leerzeilen und Leerzeichen dazukommen; write() hat den Rest Zeichen für Zeichen geprüft
      const solid = (text) => text.replace(/\s+/g, '')
      const today = isFree(md) ? normalFree(md, (text) => serialize(parse(text))) : serialize(parse(md))
      if (solid(read(doc)) !== solid(today)) throw new Error('Dieser Text sähe gemeinsam bearbeitet anders aus')
      // Das Markdown muss wieder genau diesen Text ergeben, sonst ändert jede Änderung von außen auch anderes mit
      if (read(doc) !== normal(read(doc))) throw new Error('Dieser Text wäre beim nächsten Öffnen anders')
      const bytes = state(doc)
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      return { seed: [...hash].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join(''), state: bytes }
    },
    // Markdown, das außerhalb des gemeinsamen Textes geändert wurde, als kleinste Änderung übernehmen
    edit(bytes, md) {
      const doc = open(bytes)
      write(doc, md)
      return state(doc)
    },
    body: (bytes) => read(open(bytes)),
    // Sagt dieses Markdown dasselbe wie der gemeinsame Text? Die Codeblöcke vergleichen wir zusätzlich so, wie die
    // Snippet-Auswahl sie liest: was der Editor beim Lesen weglässt, stünde sonst nur dort
    matches(bytes, md) {
      try {
        const body = read(open(bytes))
        return md === body || (isFree(md) === isFree(body) && normal(md) === body && JSON.stringify(codeBlocks(md)) === JSON.stringify(codeBlocks(body)))
      } catch {
        return false
      }
    },
    merge: (...states) => state(open(...states)),
    sv: (bytes) => Y.encodeStateVectorFromUpdate(bytes),
    diff: (bytes, sv) => (sv.length ? Y.diffUpdate(bytes, sv) : bytes),
  }
}

// Gespeicherte Texte. save() schreibt nur, wenn seit dem Lesen weder der Text (old) noch nodes.body (expect) anders geworden ist.
// nodes.body wechselt im selben Schritt mit (Trigger, Migration 013)
export function textStore(sql) {
  return {
    async get(nb, node) {
      const [row] = await sql.select('SELECT * FROM team_texts WHERE notebook_id = $1 AND node_id = $2', [nb, node])
      return row ? { ...row, state: fromB64(row.state), server: fromB64(row.server) } : null
    },
    // Eintrag und Text in EINER Abfrage: { kind, body, token, text() }, ohne gemeinsamen Text ist text() null. Nacheinander
    // gelesen gehören sie nicht sicher zusammen. Wird dazwischen gespeichert, sähe der alte Text wie eine Änderung von außen
    // aus, und gerade Getipptes würde zurückgenommen
    async load(nb, node) {
      const [row] = await sql.select(
        `SELECT n.kind, n.body AS now, t.seed, t.state, t.server, t.seq, t.body AS shared, t.dirty, t.token
         FROM nodes n LEFT JOIN team_texts t ON t.notebook_id = $1 AND t.node_id = n.id WHERE n.id = $2`, [nb, node])
      if (!row) return null
      const { kind, now, shared, ...t } = row
      return { kind, body: now, token: t.token, text: () => (t.token == null ? null : { ...t, body: shared, state: fromB64(t.state), server: fromB64(t.server) }) }
    },
    // Gibt den neuen Stand zurück oder null, wenn jemand schneller war
    async save(nb, node, expect, old, values) {
      const next = { seed: old?.seed, server: new Uint8Array(), seq: 0, dirty: 0, ...values, token: crypto.randomUUID() }
      const { rowsAffected } = await sql.execute(
        `INSERT INTO team_texts (notebook_id, node_id, seed, state, server, seq, body, plain, dirty, token)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
         WHERE EXISTS (SELECT 1 FROM nodes WHERE id = $2 AND body = $11) AND COALESCE((SELECT token FROM team_texts WHERE notebook_id = $1 AND node_id = $2), '') = $12
         ON CONFLICT (notebook_id, node_id) DO UPDATE SET seed = excluded.seed, state = excluded.state, server = excluded.server, seq = excluded.seq,
           body = excluded.body, plain = excluded.plain, dirty = excluded.dirty, token = excluded.token`,
        [nb, node, next.seed, toB64(next.state), toB64(next.server), next.seq, next.body, searchText(next.body), next.dirty ? 1 : 0, next.token, expect, old?.token ?? ''],
      )
      return rowsAffected ? next : null
    },
    drop: (nb, node) => sql.execute('DELETE FROM team_texts WHERE notebook_id = $1 AND node_id = $2', [nb, node]),
  }
}
