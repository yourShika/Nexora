// Nachfrage vor fremd geändertem Code in Team-Notizbüchern. Gemerkt wird je Seite und nur auf diesem PC (Tabelle code_ok),
// immer mit Platzhaltern statt Werten:
// - ok: hier geprüfter oder ausgeführter Code, der neueste zuerst
// - seen: bis zu welchem Stand des Servers dieser PC die Seite kannte, als er sich ok und pool gemerkt hat. Es zählt, was wirklich
//   hier angekommen war, nie eine Uhrzeit: sonst gälte eine fremde Änderung als gesehen, die erst danach ankommt
// - pool: was bei seen noch auf der Seite stand und nicht geprüft war
// - unsure: der Server weiß nicht sicher, von wem etwas ist (Sicherung zurückgespielt, oder das Markdown passt nicht zum
//   gemeinsamen Text). Das setzt der Abgleich, siehe doubt
// Ohne Tauri und React, damit die Tests es mit echten Datenbanken und dem echten Server prüfen können
import { diffLines } from './diff.js'
import { isFree, parseBoxes } from './free.js'

const MAX = 100
const EMPTY = { ok: [], seen: null, pool: [], unsure: false }

const same = (a, b) => a.lang === b.lang && a.code === b.code
const bare = ({ lang, code }) => ({ lang, code })
// Auf freien Seiten stehen die Kästen im Fenster in anderer Reihenfolge
const listed = (blocks) => JSON.stringify(blocks.map((b) => JSON.stringify(bare(b))).sort())

// Alle Codeblöcke eines Textes aus dem Editor (JSON)
export const codeIn = (json) =>
  json.type === 'codeBlock'
    ? [{ lang: json.attrs?.language || 'plaintext', code: (json.content ?? []).map((t) => t.text ?? '').join('') }]
    : (json.content ?? []).flatMap(codeIn)

// Dasselbe für das gespeicherte Markdown, auf freien Seiten aus allen Kästen
export const codeOf = (md, parse) => (isFree(md) ? parseBoxes(md).flatMap((b) => codeIn(parse(b.md))) : codeIn(parse(md)))

// Ähnlichkeit von 0 bis 1 über gemeinsame Wörter, gleiche Wörter zählen so oft, wie sie vorkommen
export function likeness(a, b) {
  const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []
  const [x, y] = [words(a), words(b)]
  if (!x.length || !y.length) return 0
  const left = new Map()
  for (const w of x) left.set(w, (left.get(w) ?? 0) + 1)
  let common = 0
  for (const w of y) if (left.get(w)) (left.set(w, left.get(w) - 1), common++)
  return (2 * common) / (x.length + y.length)
}
function nearest(block, list) {
  let best = { score: 0, block: null }
  for (const b of list) {
    const score = likeness(block.code, b.code)
    if (score > best.score) best = { score, block: b }
  }
  return best
}

// Hat die Person seit seen geschrieben? Was sich nicht vergleichen lässt, gilt als neu
export function isNewer(w, seen) {
  if (!seen || !Number.isSafeInteger(w.pos)) return true
  return w.seed ? w.seed !== seen.seed || w.pos > seen.seq : w.pos > seen.rev
}

// Muss vor dem Ausführen gefragt werden? others: wer außer mir an der Seite geschrieben hat, null = unbekannt.
// Gibt null zurück oder { names, unknown, before, since }: before ist der zuletzt geprüfte Code für den Vergleich, null beim
// ersten Lauf; since: names haben seitdem geschrieben, sonst irgendwann
export function question(block, saved, others) {
  const data = { ...EMPTY, ...saved }
  if (data.ok.some((b) => same(b, block))) return null
  const known = nearest(block, data.ok)
  // Zum Vergleichen: von etwa gleich ähnlichen der neueste (ok beginnt mit ihm)
  const before = data.ok.find((b) => likeness(block.code, b.code) >= Math.max(0.5, known.score - 0.2)) ?? null
  const ask = (list, from = before) => ({ since: !!from && !!data.seen, names: [...new Set(list.map((w) => w.name).filter(Boolean))], unknown: !others || data.unsure || list.some((w) => !w.name), before: from })
  if (!others) return ask([])
  if (!others.length && !data.unsure) return null
  const newer = others.filter((w) => isNewer(w, data.seen))
  if (!data.seen || newer.length) return ask(newer)
  // Seitdem habe nur ich geschrieben. Der Code kann trotzdem von anderen sein, wenn er schon da war und nie geprüft wurde
  const open = nearest(block, data.pool)
  const listed = data.pool.some((b) => same(b, block))
  return listed || (open.score >= 0.5 && open.score >= known.score) ? ask(others, null) : null
}

// Unsichtbare und umkehrende Zeichen sichtbar machen: mit ihnen sieht Code anders aus, als er läuft
const HIDDEN = [[0, 8], [0xb, 0x1f], [0x7f, 0x9f], [0xad], [0x34f], [0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x2028, 0x202e], [0x2060, 0x206f], [0x3164], [0xfe00, 0xfe0f], [0xfeff], [0xffa0], [0xe0000, 0xe0fff]]
export const visible = (text) =>
  Array.from(text, (c) => {
    const n = c.codePointAt(0)
    return HIDDEN.some(([a, b = a]) => n >= a && n <= b) ? `[U+${n.toString(16).toUpperCase().padStart(4, '0')}]` : c
  }).join('')

// Alle Zeilen, auch unveränderte, wenn es keinen früheren Code gibt
export const compare = (before, code) =>
  (before ? diffLines(before.code, code) : code.split('\n').map((text) => ({ type: 'same', text }))).map((d) => ({ ...d, text: visible(d.text) }))

// Seiten als unsicher merken. query liefert ihre IDs; seen fällt weg, damit die nächste Codeänderung auf jeden Fall auffällt
export const doubt = (sql, query, args) =>
  sql.execute(`${query} ON CONFLICT (node_id) DO UPDATE SET data = json_set(data, '$.unsure', json('true'), '$.seen', json('null'), '$.pool', json('[]'))`, args)
export const UNSURE = 'INSERT INTO code_ok (node_id, data) SELECT id, \'{"unsure":true}\' FROM'

// Die Seite mit dem gemerkten Stand, alles in einer Abfrage: nur dann gehören Text und Stand sicher zusammen
const PAGE = `WITH RECURSIVE up (id, parent_id) AS (
    SELECT id, parent_id FROM nodes WHERE id = $1
    UNION SELECT n.id, n.parent_id FROM nodes n JOIN up ON n.id = up.parent_id
  )
  SELECT nb.id AS nb, nb.problem, n.body, t.seed, t.seq, t.body AS shared, b.body_rev AS rev, b.gone, c.data
  FROM up JOIN team_notebooks nb ON nb.id = up.id JOIN nodes n ON n.id = $1
  LEFT JOIN team_texts t ON t.notebook_id = nb.id AND t.node_id = n.id
  LEFT JOIN team_nodes b ON b.notebook_id = nb.id AND b.id = n.id
  LEFT JOIN code_ok c ON c.node_id = n.id`

export function createCodeCheck({ sql, api, timeout = 5000, pause = 700 }) {
  async function load(page) {
    const [row] = page ? await sql.select(PAGE, [page]) : []
    if (!row) return null
    const data = { ...EMPTY, ...JSON.parse(row.data ?? '{}') }
    // In ein anderes Team-Notizbuch gezogen: die Nummern von dort gelten hier nicht
    if (data.seen && data.seen.nb !== row.nb) Object.assign(data, { seen: null, pool: [] })
    return { ...row, data }
  }
  const save = (page, data) =>
    sql.execute('INSERT INTO code_ok (node_id, data) SELECT id, $2 FROM nodes WHERE id = $1 ON CONFLICT (node_id) DO UPDATE SET data = excluded.data', [page, JSON.stringify(data)])

  // Keine Antwort, altes Gegenstück, anderes Konto: unbekannt, dann wird gefragt
  async function othersOf(row, page) {
    if (row.problem) return null
    let timer
    const late = new Promise((r) => (timer = setTimeout(() => r(null), timeout)))
    const asked = api('GET', `/api/notebooks/${encodeURIComponent(row.nb)}/writers?node=${encodeURIComponent(page)}`).then((r) => (Array.isArray(r.writers) ? r.writers : null), () => null)
    return Promise.race([asked, late]).finally(() => clearTimeout(timer))
  }

  return {
    // null: nicht fragen (auch in privaten Notizbüchern), sonst siehe question
    async check(page, block) {
      const row = await load(page)
      if (!row || row.data.ok.some((b) => same(b, block))) return null
      const others = await othersOf(row, page)
      return question(block, (await load(page))?.data, others)
    },

    // Geprüft oder ohne Nachfrage ausgeführt. blocks: alle Codeblöcke, wie sie beim Klick zu sehen waren, parse(Markdown) liest
    // sie genauso aus der Datenbank. Nur wenn beides gleich ist, gehört der Stand zu diesem Code. Kurz vorher Getipptes
    // ist manchmal noch nicht gespeichert, darum ein paar Versuche. Ohne blocks (Snippet-Auswahl) bleibt der alte Stand
    async confirm(page, block, blocks, parse) {
      for (let i = 0; i < 4; i++) {
        const row = await load(page)
        if (!row) return
        const data = { ...row.data, ok: [{ ...bare(block), at: new Date().toISOString() }, ...row.data.ok.filter((b) => !same(b, block))].slice(0, MAX) }
        const synced = row.rev != null && !row.gone && (row.shared == null || row.shared === row.body)
        let here = false
        if (blocks && synced) {
          try {
            here = listed(parse(row.body)) === listed(blocks)
          } catch {
            // nicht lesbar: der alte Stand bleibt
          }
        }
        if (here) {
          data.seen = { nb: row.nb, seed: row.seed ?? '', seq: row.seq ?? 0, rev: row.rev }
          data.pool = blocks.map(bare).filter((b) => !data.ok.some((o) => same(o, b)))
        }
        if (here || !i) await save(page, data)
        if (here || !blocks) return
        await new Promise((r) => setTimeout(r, pause))
      }
    },
  }
}
