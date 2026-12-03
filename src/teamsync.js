// Abgleich der Team-Notizbücher. Vergleicht jeden Eintrag mit seinem zuletzt abgeglichenen Stand (team_nodes, Migration 012).
// So kommt jede Änderung an, egal ob sie aus dem Editor, über MCP oder von einer Aufgabe stammt, und offline geht nichts verloren.
// Grundregeln:
// - Felder werden einzeln zusammengeführt, Text von Seiten und Listenpunkten ebenfalls (teamtext.js). Nur wo das nicht geht
//   (freie Seiten, sehr lange Seiten, unbekannter Ausgangsstand), bleibt die Server-Fassung und die eigene kommt als Seite daneben.
// - Auf dem Server Entferntes landet hier nur im Papierkorb. Wurde es hier geändert, kommt es zurück.
// - Die lokale Kopie verschwindet nur, wenn der Server "kein Zugriff" oder "beendet" meldet, nie bei Fehlern oder einem fremden Server.
// - Geschrieben wird nur, wenn der Wert seit dem Lesen gleich geblieben ist (sonst beim nächsten Lauf), denn nebenbei wird getippt.
// Ohne Tauri, damit die Tests zwei PCs gegen den echten Server laufen lassen können (teamsync.test.js).
import { doubt, UNSURE } from './codecheck.js'
import { isFree, searchText } from './free.js'
import { canShare, fromB64, textStore, toB64 } from './teamtext.js'

export const SYNC = 3 // muss zum Server passen (server/notebooks.js)

const PLAIN = ['parent_id', 'title', 'icon', 'color', 'cover', 'locked', 'template', 'sort', 'deleted_at']
// Ort, Reihenfolge und Papierkorb des Notizbuchs selbst bestimmt jede Person bei sich
const ROOT = ['title', 'icon', 'color', 'cover']
const JSON_FIELDS = ['props', 'config']
const LOCAL_CONFIG = ['onenote', 'obsidian'] // Verbindungen dieses PCs
const COLUMNS = ['kind', ...PLAIN, ...JSON_FIELDS, 'body', 'created_at']
const MAX_OPS = 200
const MAX_BYTES = 8 * 1024 * 1024
const REST = 60_000 // spätestens so oft wird das Markdown auch beim Weiterschreiben übertragen
const FILE_PAUSE = 60_000 // so oft auch ohne Änderung nach lokal geänderten Anhängen sehen

const now = () => new Date().toISOString()
// Fehler aus der Datenbank (plugin-sql) und manche aus Tauri kommen als reiner Text ohne message
const why = (e) => e?.message ?? String(e)
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
function parse(text) {
  try {
    const v = JSON.parse(text)
    return isObject(v) ? v : {}
  } catch {
    return {}
  }
}
// Gleichheit ohne Rücksicht auf die Reihenfolge der Schlüssel
const canon = (v) => JSON.stringify(v, (_, x) => (isObject(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x))
const same = (a, b) => canon(a) === canon(b)
const without = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !LOCAL_CONFIG.includes(k)))
const pickLocal = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => LOCAL_CONFIG.includes(k)))
const fieldsOf = (isRoot) => (isRoot ? ROOT : PLAIN)

// Geänderte Schlüssel; null heißt entfernt
function patchOf(local, base) {
  const out = {}
  for (const k of new Set([...Object.keys(local), ...Object.keys(base)])) if (!same(local[k], base[k])) out[k] = local[k] ?? null
  return out
}
// Hier nicht geändert → Server, sonst bleibt der eigene Wert und wird danach übertragen
function mergeKeys(local, base, remote) {
  const out = {}
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const v = same(local[k], base[k]) ? remote[k] : local[k]
    if (v !== undefined) out[k] = v
  }
  return out
}

// Dateien, auf die Texte und Titelbilder verweisen, als "bilder/…" oder "anhaenge/<uuid>/<Name>"
export function filePaths(rows) {
  const out = new Set()
  for (const r of rows) {
    for (const m of `${r.body ?? ''}\n${r.cover ?? ''}`.matchAll(/bilder\/[0-9a-f-]{36}\.\w{3,4}\b/g)) out.add(m[0])
    for (const m of (r.body ?? '').matchAll(/\[\[datei:([0-9a-f-]{36}\/[^\]|\n]+)\|/g)) out.add(`anhaenge/${m[1]}`)
  }
  return out
}

async function entryId(a) {
  const bytes = new TextEncoder().encode([a.node_id, a.kind, a.created_at, a.text].join('\n'))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
}

// sql: { select(text, args), execute(text, args) → { rowsAffected } } mit $1, $2, …
// api(method, path, body) → JSON; wirft bei Fehlern des Servers Error mit status und code, ohne Verbindung ohne status
// texts: createTexts() aus teamtext.js
// quiet: so lange nach der letzten Änderung wartet das Markdown einer Seite mit gemeinsamem Text (siehe resting)
// files: { stat(path, known), upload(id, path, base), download(id, path, hash, replace), copy(from, to), remove(path) }
export function createTeamSync({ sql, api, files, texts, device = crypto.randomUUID(), quiet = 8000 }) {
  const store = textStore(sql)
  const rejected = new Map() // Änderungen, die der Server ablehnt: "Notizbuch/Eintrag" → { key, title, message }; erst nach der nächsten Änderung neu versuchen
  const sent = new Map() // "Notizbuch/Eintrag" → Text, dessen Antwort noch fehlt: kommt er zurück, ist er kein fremder
  const fileState = new Map() // Notizbuch → { key, at, problems }
  const bodySent = new Map() // "Notizbuch/Eintrag" → wann zuletzt das Markdown übertragen wurde (oder seit wann es wartet)
  let running = null

  const at = (id) => `/api/notebooks/${encodeURIComponent(id)}`
  const notebooks = () => sql.select('SELECT * FROM team_notebooks')
  const setNotebook = (id, values) => {
    const keys = Object.keys(values)
    return sql.execute(`UPDATE team_notebooks SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(values)])
  }
  const getNode = async (id) => (await sql.select('SELECT * FROM nodes WHERE id = $1', [id]))[0]
  const getBase = async (nb, id) => (await sql.select('SELECT * FROM team_nodes WHERE notebook_id = $1 AND id = $2', [nb, id]))[0]

  // Alles unter dem Notizbuch, Eltern zuerst; dead: selbst oder darüber im Papierkorb
  const TREE = `WITH RECURSIVE t(id, depth, dead) AS (
    SELECT id, 0, 0 FROM nodes WHERE id = $1
    UNION ALL SELECT n.id, t.depth + 1, t.dead OR n.deleted_at IS NOT NULL FROM nodes n JOIN t ON n.parent_id = t.id WHERE t.depth < 200)`
  const treeIds = async (id) => new Set((await sql.select(`${TREE} SELECT id FROM t`, [id])).map((r) => r.id))

  async function insertNode(n, columns = {}) {
    const row = { parent_id: null, title: '', icon: null, color: null, cover: null, locked: 0, template: 0, body: '', props: null, config: null, sort: 0, deleted_at: null, created_at: now(), ...n, ...columns, updated_at: now() }
    row.plain = searchText(row.body)
    const keys = ['id', ...COLUMNS, 'plain', 'updated_at']
    await sql.execute(`INSERT INTO nodes (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys.map((k) => row[k] ?? null))
  }

  // Nur die geänderten Spalten und nur, wenn sie noch den gelesenen Wert haben
  async function changeNode(old, next) {
    const keys = Object.keys(next).filter((k) => next[k] !== old[k])
    if (!keys.length) return true
    const args = []
    const p = (v) => `$${args.push(v)}`
    const set = keys.map((k) => `${k} = ${p(next[k])}`)
    if (keys.includes('body')) set.push(`plain = ${p(searchText(next.body))}`)
    set.push(`updated_at = ${p(now())}`)
    const where = [`id = ${p(old.id)}`, ...keys.map((k) => `${k} IS ${p(old[k])}`)]
    return (await sql.execute(`UPDATE nodes SET ${set.join(', ')} WHERE ${where.join(' AND ')}`, args)).rowsAffected > 0
  }

  async function saveBase(nb, id, n, { gone = 0, bodyRev = 0 } = {}) {
    const keys = ['notebook_id', 'id', 'gone', 'body_rev', ...COLUMNS]
    const values = { ...n, notebook_id: nb, id, gone, body_rev: bodyRev }
    await sql.execute(`INSERT OR REPLACE INTO team_nodes (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, keys.map((k) => values[k] ?? null))
  }

  // Seite neben dem Eintrag (nie direkt in einer Liste, dort wäre sie unsichtbar); sie wird mit übertragen, alle sehen beide Fassungen
  async function conflictPage(nb, node, body, me) {
    let parent = node.parent_id
    for (let p; parent && (p = await getNode(parent)) && !['notebook', 'section', 'page'].includes(p.kind); ) parent = p.parent_id
    const when = new Date().toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })
    const id = crypto.randomUUID()
    await insertNode({ id, kind: 'page', parent_id: parent ?? nb.id, title: `${node.title || 'Ohne Titel'} (Fassung von ${me.name}, ${when})`.slice(0, 1000), body, sort: (node.sort ?? 0) + 0.5 })
    return id
  }

  // ---------- Vom Server übernehmen ----------

  async function applyNodes(nb, incoming, me, report) {
    let blocked = false
    const remote = new Map(incoming.map((n) => [n.id, n]))
    // Eltern vor Kindern, sonst fehlt beim Anlegen der Verweis
    const order = []
    const seen = new Set()
    const visit = (n) => {
      if (seen.has(n.id)) return
      seen.add(n.id)
      const parent = remote.get(n.parent_id)
      if (parent && !parent.gone) visit(parent)
      order.push(n)
    }
    for (const n of remote.values()) visit(n)
    let inTree = await treeIds(nb.id)

    // Dort entfernt, aber hier geändert oder ergänzt: die Änderung gewinnt und holt alles darüber zurück
    const keep = new Set()
    if (nb.level !== 'read' && incoming.some((n) => n.gone)) {
      for (const { row } of await differences(nb)) {
        if (!row || row.dead) continue
        for (let n = row; n && !keep.has(n.id); n = n.parent_id && (await getNode(n.parent_id))) keep.add(n.id)
      }
    }

    for (const r of order) {
      const isRoot = r.id === nb.id
      const local = await getNode(r.id)
      const base = await getBase(nb.id, r.id)
      const here = inTree.has(r.id)

      if (r.gone) {
        if (!base) continue // war hier nie abgeglichen
        const above = local && remote.get(local.parent_id)
        // Nur den obersten entfernten Eintrag in den Papierkorb, der Rest hängt darunter
        if (local && here && !isRoot && !local.deleted_at && !keep.has(r.id) && !(above?.gone && !keep.has(above.id))) {
          if (!(await changeNode(local, { deleted_at: now() }))) {
            blocked = true
            continue
          }
          report.touched.add(r.id)
        }
        await sql.execute('UPDATE team_nodes SET gone = 1 WHERE notebook_id = $1 AND id = $2', [nb.id, r.id])
        await store.drop(nb.id, r.id)
        continue
      }

      const row = { ...r, props: r.props && JSON.stringify(r.props), config: r.config && JSON.stringify(r.config) }
      const done = () => saveBase(nb.id, r.id, row, { bodyRev: r.bodyRev })
      if (!local) {
        // Hier endgültig gelöscht und dort unverändert: gleich melden wir das Löschen, nicht wieder anlegen
        if (base && !base.gone && !isRoot && nb.level !== 'read' && sameAsBase(row, base, false)) continue
        let sort = r.sort
        if (isRoot) sort = ((await sql.select('SELECT MAX(sort) AS m FROM nodes WHERE parent_id IS NULL'))[0].m ?? 0) + 1
        // Gibt es den Ort hier nicht (mehr), kommt der Eintrag direkt ins Notizbuch; der neue Ort wird danach übertragen
        await insertNode(row, isRoot ? { parent_id: null, sort, deleted_at: null } : { parent_id: inTree.has(r.parent_id) ? r.parent_id : nb.id })
        await store.drop(nb.id, r.id)
        await saveRemoteText(nb, r, row.body, null)
        inTree.add(r.id)
        await bringBackActivity(nb.id, r.id)
        await done()
        report.touched.add(r.id)
        continue
      }

      const elsewhere = base && here ? [] : await sql.select('SELECT * FROM team_nodes WHERE id = $1 AND notebook_id <> $2', [r.id, nb.id])
      const known = base ?? elsewhere[0]
      // Kommt aus einem anderen Team-Notizbuch, dort ist der Umzug noch nicht abgeglichen: nächster Lauf
      if (!here && elsewhere.some((x) => !x.gone)) {
        if (!base || base.gone) blocked = true
        continue
      }
      // Rest eines Umzugs oder hier im Papierkorb, weil dort entfernt, und jetzt zurückgeholt
      const takeAll = !!known?.gone && (!here || !!local.deleted_at)
      const movedOut = !here && !!base && !base.gone // hier gerade herausgezogen, das Entfernen wird gleich gemeldet
      if (!here && !takeAll && !movedOut) {
        report.skipped++ // privater Eintrag mit derselben ID: nie anfassen
        continue
      }

      const next = {}
      for (const f of fieldsOf(isRoot)) {
        if (movedOut && ['parent_id', 'sort', 'deleted_at'].includes(f)) continue
        if (takeAll || (known && same(local[f], known[f]))) next[f] = r[f]
      }
      if ('parent_id' in next && next.parent_id !== local.parent_id) {
        if (!inTree.has(next.parent_id)) next.parent_id = nb.id
        // Gäbe hier einen Kreis, weil der eigene Umzug noch unterwegs ist: erst den klären lassen
        if (await isBelow(next.parent_id, r.id)) {
          blocked = true
          continue
        }
      }
      if (!isRoot) {
        for (const f of JSON_FIELDS) {
          const mine = parse(local[f])
          const merged = { ...mergeKeys(without(mine), without(parse(known?.[f])), without(r[f] ?? {})), ...pickLocal(mine) }
          if (!same(merged, mine)) next[f] = JSON.stringify(merged)
        }
      }
      let copy = null
      let text = null // gemeinsamer Text: wird nach den übrigen Feldern zusammen mit body gespeichert
      const both = isRoot ? null : await store.load(nb.id, r.id)
      if (both && both.body !== local.body) {
        blocked = true // gerade gespeichert
        continue
      }
      const own = both?.text() ?? null
      if (r.text && !isRoot) {
        text = await mergeText(nb, r, local, known, own, takeAll)
        if (text.copy) copy = await conflictPage(nb, { ...local, ...next }, text.copy, me)
      } else if (local.body !== r.body && !isRoot) {
        const changedHere = !known || (local.body !== known.body && !switchedClean(r, local, own))
        const changedThere = sent.get(`${nb.id}/${r.id}`) !== r.body && (!known || known.notebook_id !== nb.id || known.body_rev !== r.bodyRev)
        if (!changedHere || changedThere) next.body = r.body
        if (changedHere && changedThere && local.body.trim()) copy = await conflictPage(nb, { ...local, ...next }, local.body, me) // erst sichern, dann überschreiben
      }
      const changed = Object.keys(next).some((k) => next[k] !== local[k])
      if (!(await changeNode(local, next))) {
        if (copy) await sql.execute('DELETE FROM nodes WHERE id = $1', [copy])
        blocked = true
        continue
      }
      if (text?.save && !(await text.save())) {
        if (copy) await sql.execute('DELETE FROM nodes WHERE id = $1', [copy])
        blocked = true
        continue
      }
      // Kein gemeinsamer Text mehr (z. B. jetzt eine freie Seite). Hat der Server nur noch keinen, bleibt der eigene
      if (own && !r.text && 'body' in next) await store.drop(nb.id, r.id)
      if (takeAll && !here) inTree = await treeIds(nb.id)
      if (copy) {
        inTree.add(copy)
        report.conflicts.push({ id: r.id, copy, title: local.title })
      }
      if (Object.keys(next).some((k) => k !== 'body' && next[k] !== local[k])) report.touched.add(r.id)
      else if (changed || text?.changed) onlyText(local, report)
      await done()
    }
    return !blocked
  }

  // Stand vom Server übernehmen. Wer nur liest, bekommt genau dessen Markdown; passt es noch nicht zum Text, kommt er später
  async function saveRemoteText(nb, r, expect, old, state = r.text && fromB64(r.text.state)) {
    if (!r.text || (nb.level === 'read' && !r.text.current)) return store.drop(nb.id, r.id)
    // Nur beim gemeinsamen Text weiß der Server sicher, wer ihn geschrieben hat. Passt das Markdown nicht dazu, wird vor dem
    // Ausführen von Code gefragt (codecheck.js). Wer nur liest, hat nie selbst geschrieben und wird ohnehin gefragt
    if (nb.level !== 'read' && r.text.current && !texts.matches(state, r.body)) await doubt(sql, `${UNSURE} nodes WHERE id = $1`, [r.id])
    const body = r.text.current ? r.body : texts.body(state)
    return store.save(nb.id, r.id, expect, old, { seed: r.text.seed, state, server: texts.sv(state), seq: r.text.seq, body })
  }

  // Frei oder wieder normal geworden, und hier war alles übertragen? Der Server ersetzt einen gemeinsamen Text nur, wenn das
  // Markdown davor alles daraus enthielt. Dann fehlt auch ohne eigene Fassung daneben nichts
  const switchedClean = (r, local, own) => isFree(local.body) !== isFree(r.body) && !!own && !own.dirty && own.body === local.body

  // Text vom Server mit dem hiesigen zusammenführen. Gibt zurück, was zu tun ist:
  // save() schreibt Text und body zusammen, copy ist eine eigene Fassung, die sich nicht zusammenführen ließ
  async function mergeText(nb, r, local, known, own, takeAll) {
    const remote = fromB64(r.text.state)
    // Passt das Markdown auf dem Server noch nicht zum Text, wird der Text gespeichert (saveRemoteText)
    const body = nb.level === 'read' || r.text.current ? r.body : texts.body(remote)
    const take = { changed: local.body !== body, save: async () => (nb.level === 'read' ? (await changeNode(local, { body: r.body })) && saveRemoteText(nb, r, r.body, own, remote).then(() => true) : saveRemoteText(nb, r, local.body, own, remote)) }
    if (takeAll || nb.level === 'read') return take
    const mine = own?.seed === r.text.seed ? own : null
    const outside = mine ? local.body !== mine.body : !known || local.body !== known.body
    const keep = local.body.trim() && local.body !== r.body ? local.body : null
    if (isFree(local.body) !== isFree(r.body)) {
      // Hier umgewandelt, auf dem Server nichts Neues (z. B. nur das eben selbst Gesendete): das überträgt gleich pushAll
      if (known?.notebook_id === nb.id && known.body_rev === r.bodyRev && r.text.current) return {}
      return known && switchedClean(r, local, own) ? take : { ...take, copy: keep }
    }
    if (mine && mine.seq >= r.text.seq) {
      // Dieser Text ist hier schon bekannt oder sogar neuer; Eigenes überträgt gleich pushAll
      if (outside || mine.dirty || mine.seq > r.text.seq || !r.text.current || local.body === r.body) return {}
      return take
    }
    if ((!outside && !mine?.dirty) || (local.body === r.body && r.text.current)) return take
    // Eigene Änderungen auf denselben Ausgangsstand beziehen, erst dann lassen sie sich zusammenführen
    let state = mine?.state
    try {
      if (!mine && known) {
        const start = await texts.seed(known.body)
        if (start.seed === r.text.seed) state = start.state
      }
      if (state && outside) state = texts.edit(state, local.body)
    } catch {
      state = null // dieses Markdown kann der Editor nicht lesen
    }
    if (!state) return { ...take, copy: keep }
    const merged = texts.merge(state, remote)
    const both = texts.body(merged)
    return { changed: both !== local.body, save: () => store.save(nb.id, r.id, local.body, own, { seed: r.text.seed, state: merged, server: texts.sv(remote), seq: r.text.seq, body: both, dirty: 1 }) }
  }

  async function isBelow(id, above) {
    for (let p = id, i = 0; p && i < 200; i++) {
      if (p === above) return true
      p = (await getNode(p))?.parent_id
    }
    return false
  }

  function sameAsBase(local, base, isRoot) {
    return fieldsOf(isRoot).every((f) => same(local[f] ?? null, base[f] ?? null)) && (isRoot || (local.body === base.body && JSON_FIELDS.every((f) => same(without(parse(local[f])), without(parse(base[f]))))))
  }

  async function applyActivity(nb, entries, report) {
    for (const a of entries) {
      const [old] = await sql.select('SELECT * FROM team_activity WHERE notebook_id = $1 AND id = $2', [nb.id, a.id])
      if (a.gone) {
        if (!old) continue
        await sql.execute('DELETE FROM activity WHERE node_id = $1 AND kind = $2 AND created_at = $3 AND text = $4', [old.node_id, old.kind, old.created_at, old.text])
        await sql.execute('DELETE FROM team_activity WHERE notebook_id = $1 AND id = $2', [nb.id, a.id])
      } else if (!old) {
        await restoreEntry(nb, a, a.mine ? null : a.author)
      } else continue
      report.activity = true
    }
  }

  async function restoreEntry(nb, a, author) {
    const key = [a.node_id, a.kind, a.created_at, a.text]
    // Der gemerkte Stand bleibt auch ohne den Eintrag erhalten, damit seine Kommentare mit ihm zurückkommen
    if ((await getNode(a.node_id)) && !(await sql.select('SELECT 1 FROM activity WHERE node_id = $1 AND kind = $2 AND created_at = $3 AND text = $4', key)).length) {
      await sql.execute('INSERT INTO activity (node_id, kind, created_at, text, author) VALUES ($1, $2, $3, $4, $5)', [...key, author])
    }
    await sql.execute('INSERT OR REPLACE INTO team_activity (notebook_id, id, node_id, kind, created_at, text, author) VALUES ($1, $2, $3, $4, $5, $6, $7)', [nb.id, a.id, ...key, author])
  }

  const bringBackActivity = (nb, id) => sql.execute('INSERT INTO activity (node_id, kind, text, created_at, author) SELECT node_id, kind, text, created_at, author FROM team_activity WHERE notebook_id = $1 AND node_id = $2', [nb, id])

  async function pullAll(nb, me, report) {
    const all = { nodes: new Map(), activity: [], files: new Map() }
    let { cursor } = nb
    for (let more = true; more; ) {
      let page
      try {
        page = await api('GET', `${at(nb.id)}/changes?since=${encodeURIComponent(cursor)}`)
      } catch (e) {
        if (e.code !== 'history_changed') throw e
        // Server aus einer älteren Sicherung: ohne gemerkten Stand neu zusammenführen. Fehlendes wird wieder hochgeladen,
        // unterschiedliche Texte kommen als Seite daneben
        for (const t of ['team_nodes', 'team_activity', 'team_files']) await sql.execute(`DELETE FROM ${t} WHERE notebook_id = $1`, [nb.id])
        // Gemeinsame Texte bleiben: was dem Server fehlt, bekommt er wieder
        await sql.execute("UPDATE team_texts SET seq = 0, server = '', dirty = 1, token = token || '+' WHERE notebook_id = $1", [nb.id])
        // Beiträge kommen danach vielleicht von anderen Konten zurück als vorher: ab jetzt im Zweifel nachfragen
        await doubt(sql, `${TREE} ${UNSURE} t WHERE true`, [nb.id])
        await setNotebook(nb.id, { cursor: '0' })
        report.rebuilt = true
        return pullAll({ ...nb, cursor: '0' }, me, report)
      }
      for (const n of page.nodes) (all.nodes.delete(n.id), all.nodes.set(n.id, n))
      all.activity.push(...page.activity)
      for (const f of page.files) all.files.set(f.path, f)
      ;({ cursor, more } = page)
    }
    const complete = await applyNodes(nb, [...all.nodes.values()], me, report)
    await applyActivity(nb, all.activity, report)
    for (const f of all.files.values()) {
      await sql.execute('INSERT INTO team_files (notebook_id, path, remote) VALUES ($1, $2, $3) ON CONFLICT(notebook_id, path) DO UPDATE SET remote = excluded.remote', [nb.id, f.path, f.hash])
    }
    // Erst weiterrücken, wenn alles übernommen ist; ein zweites Mal übernehmen ändert nichts
    if (complete) await setNotebook(nb.id, { cursor })
  }

  // ---------- Zum Server übertragen ----------

  // Unterschiede zwischen nodes und dem gemerkten Stand: { row, base, op }
  async function differences(nb) {
    const different = PLAIN.concat(JSON_FIELDS, 'body').map((f) => `n.${f} IS NOT b.${f}`).join(' OR ')
    const rows = await sql.select(
      `${TREE} SELECT n.*, t.dead AS dead FROM t JOIN nodes n ON n.id = t.id LEFT JOIN team_nodes b ON b.notebook_id = $1 AND b.id = n.id
       WHERE b.id IS NULL OR (b.gone = 1 AND t.dead = 0) OR (b.gone = 0 AND (${different})) ORDER BY t.depth`, [nb.id])
    const out = []
    for (const row of rows) {
      const isRoot = row.id === nb.id
      const base = await getBase(nb.id, row.id)
      const known = base && !base.gone ? base : null
      const op = { id: row.id, set: {} }
      if (!known) Object.assign(op, { kind: row.kind, created_at: row.created_at })
      for (const f of fieldsOf(isRoot)) if (!known || !same(row[f] ?? null, known[f] ?? null)) op.set[f] = row[f] ?? null
      if (!isRoot) {
        for (const f of JSON_FIELDS) {
          const patch = patchOf(without(parse(row[f])), without(parse(known?.[f])))
          if (Object.keys(patch).length) op.set[f] = patch
        }
        if (!known || row.body !== known.body) Object.assign(op, { body: row.body, base: base?.body_rev || null })
      }
      if (!known || Object.keys(op.set).length || op.body !== undefined) out.push({ row, base, op })
    }
    const gone = await sql.select(
      `${TREE} SELECT b.* FROM team_nodes b WHERE b.notebook_id = $1 AND b.gone = 0 AND b.id <> $1 AND b.id NOT IN (SELECT id FROM t)`, [nb.id])
    for (const base of gone) {
      const node = await getNode(base.id)
      const taken = node && (await sql.select('SELECT 1 FROM team_nodes WHERE id = $1 AND notebook_id <> $2 AND gone = 0', [base.id, nb.id])).length
      // outside: nur herausgezogen, nicht gelöscht
      out.push({ row: null, outside: taken ? null : node, base, op: { id: base.id, gone: true } })
    }
    return out
  }

  // Verlauf und Kommentare: hinzugekommen und entfernt (nur bei Einträgen, die es hier noch gibt)
  async function activityChanges(nb) {
    const entry = (a, b) => `${a}.node_id = ${b}.node_id AND ${a}.kind = ${b}.kind AND ${a}.created_at = ${b}.created_at AND ${a}.text = ${b}.text`
    const add = await sql.select(
      `${TREE} SELECT DISTINCT a.node_id, a.kind, a.created_at, a.text, a.author FROM t JOIN team_nodes n ON n.notebook_id = $1 AND n.id = t.id AND n.gone = 0
       JOIN activity a ON a.node_id = t.id WHERE NOT EXISTS (SELECT 1 FROM team_activity b WHERE b.notebook_id = $1 AND ${entry('b', 'a')}) LIMIT ${MAX_OPS}`, [nb.id])
    const remove = await sql.select(
      `${TREE} SELECT b.* FROM t JOIN team_activity b ON b.notebook_id = $1 AND b.node_id = t.id
       WHERE NOT EXISTS (SELECT 1 FROM activity a WHERE ${entry('a', 'b')}) LIMIT ${MAX_OPS}`, [nb.id])
    for (const a of add) a.id = await entryId(a)
    return { add, remove }
  }

  // Aus einer Textänderung eine Änderung am gemeinsamen Text machen. Sie wird zuerst hier gespeichert: geht die Antwort verloren,
  // wird genau dieselbe noch einmal gesendet, sonst stünde der Text doppelt da. false: gerade anders geworden, nächster Lauf
  async function withText(nb, item) {
    const { row, base, op } = item
    if (op.body === undefined || row.id === nb.id) return true
    const both = await store.load(nb.id, row.id)
    if (both?.body !== row.body) return false // gerade gespeichert: nächster Lauf
    let own = both.text()
    // Frei geworden oder wieder normal: wird ersetzt, danach beginnt der gemeinsame Text neu
    const free = isFree(row.body)
    if (own ? isFree(own.body) !== free : !canShare(row.kind, row.body)) return true
    if (!own) {
      if (!base || base.gone || !base.body_rev || !canShare(row.kind, base.body) || isFree(base.body) !== free) return true // neu: erst einmal einfacher Text
      let start
      try {
        start = await texts.seed(base.body)
        own = await store.save(nb.id, row.id, row.body, null, { seed: start.seed, state: texts.edit(start.state, row.body), body: row.body, dirty: 1 })
      } catch {
        return true // dieses Markdown kann der Editor nicht lesen: einfacher Abgleich
      }
    } else if (own.body !== row.body) own = await store.save(nb.id, row.id, row.body, own, { ...own, state: texts.edit(own.state, row.body), body: row.body, dirty: 1 })
    if (!own) return false
    item.text = own
    op.text = { seed: own.seed, seq: own.seq, update: toB64(texts.diff(own.state, own.server)), sv: toB64(texts.sv(own.state)) }
    return true
  }

  async function pushed(nb, item, result, report) {
    const { row, base, op } = item
    if (op.gone) {
      await sql.execute('UPDATE team_nodes SET gone = 1 WHERE notebook_id = $1 AND id = $2', [nb.id, op.id])
      return store.drop(nb.id, op.id)
    }
    const next = { ...row }
    if (result.reset) {
      const wanted = {}
      for (const [k, v] of Object.entries(result.reset)) next[k] = wanted[k] = JSON_FIELDS.includes(k) ? JSON.stringify({ ...parse(row[k]), ...v }) : v
      // Gibt es den Ort hier nicht, bringt ihn der nächste Abruf
      if (wanted.parent_id && !(await getNode(wanted.parent_id))) delete wanted.parent_id
      // Hat sich der Wert inzwischen wieder geändert, bleibt er und wird beim nächsten Lauf verglichen
      await changeNode(row, wanted)
    }
    // Nur ein übernommener Text gehört zu seiner neuen Nummer. Sonst kennt dieser PC den Text dazu noch nicht:
    // der nächste Abruf bringt die fremde Fassung und legt bei einem Konflikt die eigene daneben
    const took = op.body !== undefined && !result.conflict && result.text?.current !== false
    if (result.conflict || (took && !op.text)) await store.drop(nb.id, op.id)
    else if (result.text) {
      // Fehlte hier etwas, steht jetzt beides im Text; das Markdown dazu überträgt der nächste Durchgang
      const state = result.text.update ? texts.merge(item.text.state, fromB64(result.text.update)) : item.text.state
      const body = result.text.update ? texts.body(state) : row.body
      await store.save(nb.id, op.id, row.body, item.text, { ...item.text, state, server: texts.sv(state), seq: result.text.seq, body, dirty: 0 })
      if (body !== row.body) onlyText(row, report)
    }
    if (!took) next.body = base?.body ?? ''
    await saveBase(nb.id, op.id, next, { bodyRev: took ? result.bodyRev : (base?.body_rev ?? 0) })
  }

  async function send(nb, items, report) {
    try {
      for (const { op } of items) if (op.body !== undefined) sent.set(`${nb.id}/${op.id}`, op.body)
      const { results } = await api('POST', `${at(nb.id)}/changes`, { sync: SYNC, device, ops: items.map((x) => x.op) })
      for (const [i, item] of items.entries()) {
        await pushed(nb, item, results[i], report)
        sent.delete(`${nb.id}/${item.op.id}`)
      }
      report.sent += items.length
      if (results.some((r) => r.conflict || r.reset || r.text?.current === false)) report.again = true
    } catch (e) {
      // Eine ungültige Änderung darf die anderen nicht aufhalten: halbieren, bis sie allein übrig ist
      if (e.status !== 400 && e.status !== 413) throw e
      for (const { op } of items) sent.delete(`${nb.id}/${op.id}`)
      if (items.length > 1) {
        const half = Math.ceil(items.length / 2)
        await send(nb, items.slice(0, half), report)
        await send(nb, items.slice(half), report)
      } else {
        const { row, base, op } = items[0]
        rejected.set(`${nb.id}/${op.id}`, { key: items[0].key, title: (row ?? base).title, message: e.message })
      }
    }
  }

  // Nur der Text ist anders: dafür muss niemand den ganzen Baum neu laden. Punkte zeigen dort den Stand ihrer Checkliste
  const onlyText = (row, report) => (row.kind === 'row' ? report.touched : report.texts).add(row.id)

  // Wird an einem gemeinsamen Text gerade geschrieben? Seine Änderungen überträgt die offene Seite sofort. Das Markdown
  // dazu (für Verlauf und Suche) darf warten, sonst liefe bei jedem Satz ein ganzer Abgleich
  async function resting(nb, { row, base, op }) {
    if (!quiet || !row || !base || base.gone || op.body === undefined || op.kind || Object.keys(op.set).length) return false
    if (isFree(row.body) !== isFree(base.body)) return false // frei oder wieder normal geworden: sofort, sonst arbeiten andere am alten Text weiter
    const key = `${nb.id}/${row.id}`
    if (!(Date.now() - Date.parse(row.updated_at) < quiet)) return bodySent.delete(key), false
    if (!(await sql.select('SELECT 1 FROM team_texts WHERE notebook_id = $1 AND node_id = $2', [nb.id, row.id])).length) return false
    if (!bodySent.has(key)) bodySent.set(key, Date.now())
    if (Date.now() - bodySent.get(key) < REST) return true
    bodySent.set(key, Date.now())
    return false
  }

  async function pushAll(nb, report, all) {
    const items = []
    for (const x of await differences(nb)) {
      if (!all && (await resting(nb, x))) continue
      x.key = canon(x.op)
      if (rejected.get(`${nb.id}/${x.op.id}`)?.key === x.key) continue
      if (x.row && !(await withText(nb, x))) report.again = true
      else items.push(x)
    }
    for (const x of items) rejected.delete(`${nb.id}/${x.op.id}`)
    let batch = []
    let bytes = 0
    for (const item of items) {
      const size = canon(item.op).length
      if (batch.length && (batch.length >= MAX_OPS || bytes + size > MAX_BYTES)) {
        await send(nb, batch, report)
        batch = []
        bytes = 0
      }
      batch.push(item)
      bytes += size
    }
    if (batch.length) await send(nb, batch, report)

    for (let i = 0; i < 100; i++) {
      const { add, remove } = await activityChanges(nb)
      if (!add.length && !remove.length) break
      const { kept } = await api('POST', `${at(nb.id)}/changes`, { sync: SYNC, device, add: add.map(({ author, ...a }) => a), remove: remove.map((a) => a.id) })
      for (const a of add) await sql.execute('INSERT OR REPLACE INTO team_activity (notebook_id, id, node_id, kind, created_at, text, author) VALUES ($1, $2, $3, $4, $5, $6, $7)', [nb.id, a.id, a.node_id, a.kind, a.created_at, a.text, a.author])
      for (const a of remove) {
        // Fremde Kommentare entfernt nur, wer verwalten darf: sonst wieder einsetzen
        const back = kept.find((k) => k.id === a.id)
        if (back) await restoreEntry(nb, back, back.author)
        else await sql.execute('DELETE FROM team_activity WHERE notebook_id = $1 AND id = $2', [nb.id, a.id])
      }
      report.activity ||= kept.length > 0
      report.sent += add.length + remove.length
    }
  }

  // ---------- Dateien ----------

  async function syncFiles(nb, me, report) {
    const [mark] = await sql.select(`${TREE} SELECT COUNT(*) || ' ' || COALESCE(MAX(n.updated_at), '') || ' ' || (SELECT COALESCE(group_concat(remote), '') FROM team_files WHERE notebook_id = $1) AS key FROM t JOIN nodes n ON n.id = t.id`, [nb.id])
    const state = fileState.get(nb.id)
    if (state && state.key === mark.key && Date.now() - state.at < FILE_PAUSE) return
    const problems = []
    const used = filePaths(await sql.select(`${TREE} SELECT n.body, n.cover FROM t JOIN nodes n ON n.id = t.id WHERE n.cover IS NOT NULL OR instr(n.body, 'bilder/') OR instr(n.body, '[[datei:')`, [nb.id]))
    const known = new Map((await sql.select('SELECT * FROM team_files WHERE notebook_id = $1', [nb.id])).map((f) => [f.path, f]))
    for (const path of used) {
      const f = known.get(path) ?? { remote: null, base: null }
      const save = (hash, s) => sql.execute(
        'INSERT OR REPLACE INTO team_files (notebook_id, path, remote, base, size, mtime) VALUES ($1, $2, $3, $3, $4, $5)', [nb.id, path, hash, s?.size ?? null, s?.mtime ?? null])
      const fetch = async (replace) => {
        await save(f.remote, await files.download(nb.id, path, f.remote, replace))
        report.files = true
      }
      try {
        const s = await files.stat(path, f.base ? { hash: f.base, size: f.size, mtime: f.mtime } : null)
        if (!s) {
          if (f.remote) await fetch(null)
        } else if (s.hash === f.remote) {
          if (f.base !== s.hash || f.size !== s.size || f.mtime !== s.mtime) await save(s.hash, s)
        } else if (f.remote && f.base === s.hash) await fetch(s.hash)
        else if (nb.level === 'read') continue // lokale Änderung ohne Recht bleibt nur hier
        else if (!f.remote || f.base === f.remote) await save((await files.upload(nb.id, path, f.remote, s.hash)).hash, s)
        else {
          // Beide geändert: die eigene Fassung bekommt einen neuen Platz und eine Seite mit Verweis
          const to = path.startsWith('bilder/') ? `bilder/${crypto.randomUUID()}.${path.split('.').pop()}` : `anhaenge/${crypto.randomUUID()}/${path.split('/')[2]}`
          await files.copy(path, to)
          const [owner] = await sql.select(`${TREE} SELECT n.* FROM t JOIN nodes n ON n.id = t.id WHERE instr(n.body, $2) OR n.cover = $2 ORDER BY t.dead LIMIT 1`, [nb.id, path.replace(/^anhaenge\//, '')])
          const name = path.split('/').pop()
          const link = to.startsWith('bilder/') ? `![](${to})` : `[[datei:${to.slice('anhaenge/'.length)}|${s.size}]]`
          const id = await conflictPage(nb, owner ?? { title: name, parent_id: nb.id }, `Diese Datei wurde gleichzeitig geändert. Das ist die Fassung von ${me.name}:\n\n${link}`, me)
          report.conflicts.push({ id: owner?.id ?? nb.id, copy: id, title: name })
          report.touched.add(id)
          await fetch(s.hash)
        }
      } catch (e) {
        if (['no_access', 'ended', 'level', 'unknown_notebook'].includes(e.code) || e.offline) throw e
        // Hat gerade jemand anderes hochgeladen, kommt seine Fassung mit dem nächsten Abruf
        if (e.code === 'file_changed') report.again = true
        else problems.push({ title: path.split('/').pop(), message: why(e) })
      }
    }
    fileState.set(nb.id, { key: mark.key, at: Date.now(), problems })
  }

  // ---------- Retten und entfernen ----------

  const valueText = (v) => (Array.isArray(v) ? v.join(', ') : isObject(v) ? JSON.stringify(v) : String(v))

  // Nicht übertragene eigene Inhalte in ein neues privates Notizbuch; gibt seine ID zurück oder null, wenn nichts offen ist.
  // Ganz Neues zieht samt Unterseiten um, von geänderten Einträgen kommt eine Kopie
  async function rescue(nb) {
    const items = await differences(nb)
    const fresh = new Set(items.filter((x) => x.row && (!x.base || x.base.gone)).map((x) => x.row.id))
    const tops = items.map((x) => x.row).filter((r) => r && !r.dead && r.id !== nb.id && r.kind !== 'row' && fresh.has(r.id) && !fresh.has(r.parent_id))
    const moved = new Set()
    for (const top of tops) for (const id of await treeIds(top.id)) if (fresh.has(id)) moved.add(id)

    const pages = []
    for (const { row: inside, outside, base } of items) {
      const row = inside ?? outside
      if (!row || row.dead || row.id === nb.id || moved.has(row.id)) continue
      const isNew = fresh.has(row.id)
      const props = row.kind === 'row' ? Object.entries(patchOf(parse(row.props), isNew ? {} : parse(base.props))).filter(([, v]) => v !== null && v !== '') : []
      const body = isNew || row.body !== base.body ? row.body : ''
      if (!props.length && !body.trim() && !(isNew && row.kind === 'row')) continue
      const fields = props.length ? (parse((await getNode(row.parent_id))?.config).fields ?? []) : []
      const list = props.map(([k, v]) => {
        const f = fields.find((x) => x.id === k)
        const name = (x) => f?.options?.find((o) => o.id === x)?.name ?? x
        return `- **${f?.name ?? k}:** ${valueText(Array.isArray(v) ? v.map(name) : name(v))}`
      })
      pages.push({ title: row.title, body: isFree(body) ? body : [list.join('\n'), body].filter((x) => x.trim()).join('\n\n') })
    }
    for (const c of (await activityChanges(nb)).add.filter((a) => a.kind === 'comment' && !a.author && !moved.has(a.node_id))) {
      const on = await getNode(c.node_id)
      pages.push({ title: `Kommentar zu ${on?.title || 'Ohne Titel'}`, body: `Vom ${new Date(c.created_at).toLocaleString('de-DE')}:\n\n${c.text}` })
    }
    if (!pages.length && !tops.length) return null

    const id = crypto.randomUUID()
    const [{ m }] = await sql.select('SELECT MAX(sort) AS m FROM nodes WHERE parent_id IS NULL')
    await insertNode({ id, kind: 'notebook', title: `Eigene Änderungen: ${nb.title || 'Ohne Titel'}`, sort: (m ?? 0) + 1 })
    // Bekanntes, das in Neues gezogen wurde, gehört nicht mit ins private Notizbuch
    for (const top of tops) {
      for (const inner of await sql.select('WITH RECURSIVE t(id, parent_id) AS (SELECT id, parent_id FROM nodes WHERE id = $1 UNION ALL SELECT n.id, n.parent_id FROM nodes n JOIN t ON n.parent_id = t.id) SELECT * FROM t', [top.id])) {
        if (!fresh.has(inner.id)) await sql.execute('UPDATE nodes SET parent_id = $1 WHERE id = $2', [nb.id, inner.id])
      }
      await sql.execute('UPDATE nodes SET parent_id = $1 WHERE id = $2', [id, top.id])
    }
    for (const [i, p] of pages.entries()) await insertNode({ id: crypto.randomUUID(), parent_id: id, kind: 'page', title: p.title || 'Ohne Titel', body: p.body, sort: 1e6 + i })
    return id
  }

  async function forget(id) {
    for (const t of ['team_nodes', 'team_activity', 'team_files', 'team_texts']) await sql.execute(`DELETE FROM ${t} WHERE notebook_id = $1`, [id])
    await sql.execute('DELETE FROM team_notebooks WHERE id = $1', [id])
    fileState.delete(id)
    for (const k of rejected.keys()) if (k.startsWith(`${id}/`)) rejected.delete(k)
  }

  // Zugriff entzogen oder Teilen beendet: Kopie samt Dateien entfernen, die sonst nirgends vorkommen
  async function removeCopy(nb, reason, report) {
    const rescued = await rescue(nb)
    const paths = (await sql.select('SELECT path FROM team_files WHERE notebook_id = $1', [nb.id])).map((f) => f.path)
    await sql.execute(`${TREE} DELETE FROM nodes WHERE id IN (SELECT id FROM t)`, [nb.id])
    for (const path of paths) {
      const key = path.replace(/^anhaenge\//, '')
      const [{ n }] = await sql.select(
        `SELECT (SELECT COUNT(*) FROM nodes WHERE instr(body, $1) OR cover = $1) + (SELECT COUNT(*) FROM versions WHERE instr(body, $1))
          + (SELECT COUNT(*) FROM settings WHERE substr(key, 1, 5) = 'bild:' AND instr(value, $1)) + (SELECT COUNT(*) FROM team_files WHERE notebook_id <> $2 AND path = $3) AS n`, [key, nb.id, path])
      if (n) continue
      await files.remove(path).catch(() => {})
      await sql.execute("DELETE FROM ocr WHERE file = $1 OR substr(file, 1, length($2)) = $2", [path, `datei:${key}|`])
    }
    await forget(nb.id)
    report.removed.push({ title: nb.title, reason, rescued })
    if (rescued) report.touched.add(rescued)
  }

  // Nur Lesen, aber hier steht etwas anderes: eigenes retten, dann auf den Stand des Servers zurück
  async function revert(nb, report) {
    const items = await differences(nb)
    const { add } = await activityChanges(nb)
    if (items.length || add.length) {
      const rescued = await rescue(nb)
      if (rescued) {
        report.reverted.push({ title: nb.title, rescued })
        report.touched.add(rescued)
      }
      // Endgültig Gelöschtes wieder anlegen (Eltern zuerst), dann alles Bekannte an seinen Platz
      const missing = new Map(items.filter((x) => !x.row && !x.outside).map((x) => [x.base.id, x.base]))
      const create = async (base) => {
        if (!missing.delete(base.id)) return
        if (missing.has(base.parent_id)) await create(missing.get(base.parent_id))
        if (await getNode(base.id)) return // gehört jetzt zu einem anderen Team-Notizbuch
        await insertNode(base, { parent_id: (await getNode(base.parent_id)) ? base.parent_id : nb.id })
        await bringBackActivity(nb.id, base.id)
        report.touched.add(base.id)
      }
      for (const base of [...missing.values()]) await create(base)
      for (const { row, outside, base } of items) {
        const node = row ?? outside
        if (!node || !base || base.gone) continue
        const isRoot = node.id === nb.id
        const next = Object.fromEntries([...fieldsOf(isRoot), ...(isRoot ? [] : ['body'])].map((f) => [f, base[f]]))
        if (!isRoot) for (const f of JSON_FIELDS) next[f] = JSON.stringify({ ...parse(base[f]), ...pickLocal(parse(node[f])) })
        if ('parent_id' in next && (!(await getNode(next.parent_id)) || (await isBelow(next.parent_id, node.id)))) next.parent_id = nb.id
        await changeNode(await getNode(node.id), next) // rescue kann den Ort schon geändert haben
        if (next.body !== node.body) await store.drop(nb.id, node.id)
        report.touched.add(node.id)
      }
      // Was hier neu war, ist jetzt im privaten Notizbuch; übrig sind kopierte Listenpunkte und Neues im Papierkorb
      for (const { row } of items.filter((x) => x.row && !x.base).reverse()) {
        if (row.id === nb.id || !(await isBelow(row.id, nb.id)) || (await sql.select('SELECT 1 FROM nodes WHERE parent_id = $1 LIMIT 1', [row.id])).length) continue
        await sql.execute('DELETE FROM nodes WHERE id = $1 AND body = $2 AND title = $3', [row.id, row.body, row.title])
        report.touched.add(row.id)
      }
      const known = new Set((await sql.select('SELECT id FROM team_nodes WHERE notebook_id = $1', [nb.id])).map((n) => n.id))
      for (const a of add.filter((x) => known.has(x.node_id))) await sql.execute('DELETE FROM activity WHERE node_id = $1 AND kind = $2 AND created_at = $3 AND text = $4', [a.node_id, a.kind, a.created_at, a.text])
    }
    for (const a of (await activityChanges(nb)).remove) await restoreEntry(nb, a, a.author)
  }

  // ---------- Ein Durchgang ----------

  async function syncOne(nb, me, cursor, report, all) {
    const root = await getNode(nb.id)
    if (root?.deleted_at) return setNotebook(nb.id, { problem: 'trashed' }) // ruht, bis es wiederhergestellt ist
    if (!root && nb.cursor !== '0') {
      // Hier endgültig gelöscht: frisch holen statt auf dem Server löschen
      for (const t of ['team_nodes', 'team_activity', 'team_files', 'team_texts']) await sql.execute(`DELETE FROM ${t} WHERE notebook_id = $1`, [nb.id])
      await setNotebook(nb.id, { cursor: '0' })
      nb = { ...nb, cursor: '0' }
    }
    // Ganzer Stand, nicht nur die Nummer: nach dem Zurückspielen einer Sicherung kann sie zufällig gleich sein
    if (nb.cursor === '0' || nb.cursor !== cursor) await pullAll(nb, me, report)
    if (!(await getNode(nb.id))) return // geteilt, aber der Inhaber hat noch nichts übertragen
    if (nb.level === 'read') await revert(nb, report)
    await syncFiles(nb, me, report)
    if (nb.level !== 'read') await pushAll(nb, report, all)
    if (nb.problem || !nb.synced_at || Date.now() - Date.parse(nb.synced_at) > 30_000) await setNotebook(nb.id, { problem: null, synced_at: now() })
  }

  async function cycle(all) {
    const report = { touched: new Set(), texts: new Set(), conflicts: [], added: [], removed: [], reverted: [], problems: [], skipped: 0, sent: 0, activity: false, files: false, again: false, rebuilt: false, changed: false, me: null, assigned: [] }
    const mine = await notebooks()
    const st = await api('POST', '/api/notebooks/status', { known: mine.map((n) => n.id) })
    if (st.sync !== SYNC) throw new Error((st.sync ?? 1) < SYNC ? 'Der Team-Server ist zu alt. Bitte aktualisiere ihn auf mindestens 0.62.0.' : 'Diese Nexora-Version ist zu alt für den Team-Server. Bitte aktualisiere Nexora auf diesem PC.')
    report.me = st.me
    report.assigned = st.assigned ?? [] // fehlt vor Server 0.59.0
    const remote = new Map(st.notebooks.map((n) => [n.id, n]))

    for (const nb of mine) {
      const r = remote.get(nb.id)
      const reason = st.missing[nb.id]
      const problem = nb.server_id !== st.serverId ? 'other_server' : nb.user_id !== st.me.id ? 'other_user' : reason === 'unknown_notebook' ? 'unknown_notebook' : null
      if (problem) {
        if (nb.problem !== problem) (await setNotebook(nb.id, { problem }), (report.changed = true))
      } else if (reason === 'ended' && nb.is_owner) {
        await forget(nb.id) // am anderen PC beendet: gehört wieder nur mir
        report.changed = true
      } else if (reason === 'ended' || reason === 'no_access') {
        await removeCopy(nb, reason, report)
        report.changed = true
      } else if (r) {
        const info = { title: r.title, owner: r.owner ?? '', is_owner: r.isOwner ? 1 : 0, level: r.level }
        if (Object.keys(info).some((k) => info[k] !== nb[k])) (await setNotebook(nb.id, info), (report.changed = true))
      }
    }
    for (const r of remote.values()) {
      if (mine.some((n) => n.id === r.id)) continue
      if (await getNode(r.id)) {
        // Liegt hier schon als privates Notizbuch: nie von selbst mit dem geteilten zusammenführen
        report.problems.push({ id: r.id, title: r.title, message: `Dieses Notizbuch gibt es auf diesem PC schon als privates Notizbuch und wird nicht abgeglichen.${r.isOwner ? ' Mit „Teilen“ verbindest du es wieder.' : ''}` })
        continue
      }
      await register(r.id, st, r)
      report.added.push(r)
      report.changed = true
    }

    for (const nb of await notebooks()) {
      const r = remote.get(nb.id)
      if (!r || nb.server_id !== st.serverId || nb.user_id !== st.me.id) continue
      try {
        await syncOne(nb, st.me, r.cursor, report, all)
      } catch (e) {
        if (e.offline) throw e
        // Rechte haben sich während des Laufs geändert: der nächste Durchgang klärt es über den Status
        if (['no_access', 'ended', 'level', 'unknown_notebook'].includes(e.code)) report.again = true
        else report.problems.push({ id: nb.id, title: nb.title, message: why(e) })
      }
      for (const [k, p] of rejected) if (k.startsWith(`${nb.id}/`)) report.problems.push({ id: nb.id, title: p.title, message: p.message })
      for (const p of fileState.get(nb.id)?.problems ?? []) report.problems.push({ id: nb.id, ...p })
    }
    return report
  }

  const register = (id, st, r) =>
    sql.execute('INSERT INTO team_notebooks (id, server_id, user_id, title, owner, is_owner, level) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, st.serverId, st.me.id, r.title, r.owner ?? '', r.isOwner ? 1 : 0, r.level])

  // Immer nur ein Durchgang gleichzeitig; Teilen und Beenden warten ihn ab
  const exclusive = async (fn) => {
    while (running) await running.catch(() => {})
    running = fn()
    try {
      return await running
    } finally {
      running = null
    }
  }

  return {
    // all: auch Markdown, das sonst noch wartet, zum Beispiel bevor das Teilen endet
    run: ({ all = false } = {}) => exclusive(() => cycle(all)),
    list: notebooks,

    share: (id) => exclusive(async () => {
      const root = await getNode(id)
      if (root?.kind !== 'notebook' || root.deleted_at) throw new Error('Nur ein Notizbuch lässt sich teilen.')
      if (root.area === 'privat') throw new Error('Notizbücher aus dem Bereich Privat lassen sich nicht teilen. Verschiebe es zuerst in den Bereich Arbeit.')
      const config = parse(root.config)
      const linked = config.onenote ? 'OneNote' : config.obsidian ? 'Obsidian' : null
      if (linked) throw new Error(`Das Notizbuch ist mit ${linked} verbunden. Löse zuerst die Verbindung, sonst ändern zwei Abgleiche dieselben Seiten.`)
      if ((await sql.select('SELECT 1 FROM team_notebooks WHERE id = $1', [id])).length) return
      const st = await api('POST', '/api/notebooks/status', { known: [] })
      await api('POST', '/api/notebooks', { id, title: root.title })
      await register(id, st, { title: root.title, owner: st.me.name, isOwner: true, level: 'manage' })
    }),

    // Beim Inhaber bleibt das Notizbuch als privates stehen, bei allen anderen verschwindet es
    end: (id) => exclusive(async () => {
      await api('DELETE', at(id))
      await forget(id)
    }),

    // Noch nicht übertragen: Anzahl für die Anzeige
    async pending(id) {
      const [nb] = await sql.select('SELECT * FROM team_notebooks WHERE id = $1', [id])
      return nb ? (await differences(nb)).length : 0
    },

    // Server oder Konto gibt es so nicht mehr: der Inhaber macht seine Kopie wieder zu einem privaten Notizbuch
    release: (id) => exclusive(async () => {
      const [nb] = await sql.select('SELECT * FROM team_notebooks WHERE id = $1', [id])
      if (!nb?.is_owner || !['unknown_notebook', 'other_server', 'other_user'].includes(nb.problem)) throw new Error('Das geht nur, wenn der Abgleich dauerhaft ruht und das Notizbuch dir gehört.')
      await forget(id)
    }),

    // Kehrt zurück, sobald der Server für diese Person etwas Neues hat, spätestens nach 25 s
    async watch(tag) {
      const known = (await notebooks()).map((n) => n.id)
      return (await api('POST', '/api/notebooks/status', { known, tag, wait: tag ? 25_000 : 0 })).tag
    },

    // „Wird bearbeitet von …“: how ist nichts (belegen), { check: true } oder { release: true }
    hold: (id, node, how) => api('POST', `${at(id)}/editing`, { node, device, ...how }),
    api,
  }
}
