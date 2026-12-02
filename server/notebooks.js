// Team-Notizbücher: Rechte, Freigaben und Abgleich. Der Server prüft bei jedem Aufruf das Recht am Notizbuch;
// Server-Admins haben ohne eigenes Recht keinen Zugriff auf Inhalte
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { assignedIds, markSeen, openAssigned, trackAssigned } from './assign.js'
import { audit, getSetting, setSetting, tx } from './db.js'
import { HttpError } from './errors.js'
import { poke, until } from './live.js'
import { addUpdate, b64, bytes, checkSeed, cleanVersions, dropText, getText, keepVersion, listVersions, missing, oneVersion, otherEditors, wrote } from './texts.js'

// Stand des Abgleichs. Ältere Apps kennen gemeinsame Texte nicht und würden sie überschreiben
export const SYNC = 3
const CANVAS = '<!-- nexora:canvas -->' // freie Seite (src/free.js). Wechselt eine Seite die Art, beginnt ihr gemeinsamer Text neu
const LEVELS = { read: 1, edit: 2, manage: 3 }
const LEVEL_NAMES = { read: 'Lesen', edit: 'Bearbeiten', manage: 'Verwalten' }
const ID = /^[\w-]{1,64}$/
const KINDS = ['section', 'page', 'database', 'row']
const MAX_BODY = 8 * 1024 * 1024
const MAX_JSON = 2 * 1024 * 1024
const MAX_OPS = 500
export const PULL = { rows: 500, bytes: 6 * 1024 * 1024 } // höchstens so viel je Antwort (Tests setzen es herunter)

const now = () => new Date().toISOString()
const bad = (message) => new HttpError(400, message)

// Feste Kennung dieses Servers: die App gleicht ein Notizbuch nur mit dem Server ab, von dem es stammt
export function serverId(db) {
  let id = getSetting(db, 'server.id')
  if (!id) setSetting(db, 'server.id', (id = randomUUID()))
  return id
}

const row = (db, id) => db.prepare('SELECT * FROM notebooks WHERE id = ?').get(id)

// Höchstes Recht aus Inhaber, eigener Freigabe und Entra-Gruppen; null ohne Zugriff
function levelOf(db, me, nb) {
  if (nb.owner_id === me.id) return 'manage'
  const groups = new Set(me.groups)
  return db.prepare('SELECT kind, subject, level FROM shares WHERE notebook_id = ?').all(nb.id)
    .filter((s) => (s.kind === 'user' ? s.subject === me.id : groups.has(s.subject)))
    .reduce((best, s) => (LEVELS[s.level] > (LEVELS[best] ?? 0) ? s.level : best), null)
}

// Diese drei Fälle muss die App sicher unterscheiden: nur bei no_access und ended entfernt sie ihre Kopie
function need(db, me, id, level = 'read') {
  const nb = row(db, id)
  if (!nb) throw new HttpError(404, 'Der Server kennt dieses Notizbuch nicht.', { code: 'unknown_notebook' })
  if (nb.ended_at) throw new HttpError(410, 'Dieses Notizbuch wird nicht mehr geteilt.', { code: 'ended' })
  const mine = levelOf(db, me, nb)
  if (!mine) throw new HttpError(403, 'Du hast keinen Zugriff auf dieses Notizbuch.', { code: 'no_access' })
  if (LEVELS[mine] < LEVELS[level]) throw new HttpError(403, `Dafür brauchst du das Recht „${LEVEL_NAMES[level]}“.`, { code: 'level' })
  return { ...nb, level: mine }
}

const OWNER = '(SELECT name FROM users WHERE users.id = notebooks.owner_id) AS ownerName'
const list = (db) => db.prepare(`SELECT *, ${OWNER} FROM notebooks WHERE ended_at IS NULL ORDER BY title COLLATE NOCASE`).all()

// Was die App alle paar Sekunden fragt: alle Notizbücher mit Zugriff und der Grund für jedes, das sie kennt und das fehlt
export function status(db, me, known = []) {
  if (!Array.isArray(known) || known.length > 1000) throw bad('Ungültige Liste')
  const notebooks = list(db).map((nb) => ({ nb, level: levelOf(db, me, nb) })).filter((x) => x.level)
    .map(({ nb, level }) => ({ id: nb.id, title: nb.title, cursor: cursorAt(db, nb.id, nb.rev), level, owner: nb.ownerName, isOwner: nb.owner_id === me.id }))
  const missing = {}
  for (const id of known) {
    if (typeof id !== 'string' || notebooks.some((n) => n.id === id)) continue
    const nb = row(db, id)
    missing[id] = !nb ? 'unknown_notebook' : nb.ended_at ? 'ended' : 'no_access'
  }
  const mine = new Set(notebooks.map((n) => n.id))
  return { sync: SYNC, serverId: serverId(db), me: { id: me.id, name: me.name }, notebooks, missing, assigned: openAssigned(db, me, (id) => mine.has(id)) }
}

// Wartet, bis sich etwas geändert hat, was diese Person sehen darf. tag steht für die letzte Antwort
export function watchStatus(db, who, { known, tag, wait }, { res, check }) {
  let me = who
  return until('status', {
    wait, res,
    check: async () => (me = await check()),
    ready: (timeUp) => {
      const st = status(db, me, known)
      const now = createHash('sha256').update(JSON.stringify(st)).digest('hex').slice(0, 32)
      return now !== tag || timeUp ? { ...st, tag: now } : undefined
    },
  })
}

function bump(db, id) {
  const { rev } = db.prepare('UPDATE notebooks SET rev = rev + 1 WHERE id = ? RETURNING rev').get(id)
  db.prepare('INSERT INTO revisions (notebook_id, rev, token) VALUES (?, ?, ?)').run(id, rev, randomBytes(8).toString('hex'))
  poke('status')
  return rev
}

const cursorAt = (db, id, rev) => (rev === 0 ? '0' : `${rev}.${db.prepare('SELECT token FROM revisions WHERE notebook_id = ? AND rev = ?').get(id, rev)?.token}`)

function revOf(db, nb, since) {
  if (since === '0') return 0
  const rev = Number(String(since).split('.')[0])
  if (!Number.isSafeInteger(rev) || rev < 1) throw bad('Ungültiger Stand')
  // Server aus einer älteren Sicherung: der Stand der App ist hier unbekannt
  if (rev > nb.rev || cursorAt(db, nb.id, rev) !== since) throw new HttpError(409, 'Der Server wurde auf einen anderen Stand zurückgesetzt.', { code: 'history_changed' })
  return rev
}

// ---------- Anlegen, Freigeben, Übertragen ----------

export function createNotebook(db, me, { id, title }) {
  if (typeof id !== 'string' || !ID.test(id) || typeof title !== 'string' || title.length > 1000) throw bad('Ungültiges Notizbuch')
  return tx(db, () => {
    const old = row(db, id)
    if (old && !old.ended_at) {
      if (old.owner_id === me.id) return { id } // Antwort ging verloren, nochmal gesendet
      throw new HttpError(409, 'Dieses Notizbuch wird schon von jemand anderem geteilt.', { code: 'exists' })
    }
    // Beendet und vom selben Inhaber neu geteilt: frisch anfangen, ohne alte Freigaben. rev zählt weiter,
    // damit ein alter Stand auf einem anderen PC nicht zufällig passt. editors bleibt: fremder Code gilt auch danach als fremd
    if (old && old.owner_id !== me.id) throw new HttpError(409, 'Dieses Notizbuch hat schon jemand anderes geteilt.', { code: 'exists' })
    if (old) {
      for (const t of ['shares', 'nodes', 'activity', 'files', 'revisions', 'texts', 'versions', 'assignments']) db.prepare(`DELETE FROM ${t} WHERE notebook_id = ?`).run(id)
      db.prepare('UPDATE notebooks SET title = ?, ended_at = NULL, created_at = ? WHERE id = ?').run(title, now(), id)
      bump(db, id)
    } else db.prepare('INSERT INTO notebooks (id, title, owner_id, created_at) VALUES (?, ?, ?, ?)').run(id, title, me.id, now())
    audit(db, me, 'notebook.create', title, 'Geteilt')
    poke('status')
    return { id }
  })
}

export function endNotebook(db, me, id) {
  tx(db, () => {
    const nb = need(db, me, id)
    if (nb.owner_id !== me.id) throw new HttpError(403, 'Nur der Inhaber kann das Teilen beenden.', { code: 'level' })
    db.prepare('UPDATE notebooks SET ended_at = ? WHERE id = ?').run(now(), id)
    audit(db, me, 'notebook.end', nb.title, 'Teilen beendet')
    poke('status')
  })
}

function sharesOf(db, id) {
  return db.prepare(`SELECT s.kind, s.subject, s.level, u.name, u.email, u.status FROM shares s LEFT JOIN users u ON s.kind = 'user' AND u.id = s.subject
    WHERE s.notebook_id = ? ORDER BY s.kind DESC, COALESCE(u.name, s.subject) COLLATE NOCASE`).all(id)
    .map((s) => ({ ...s, name: s.name ?? s.subject }))
}

function details(db, nb, me) {
  const owner = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(nb.owner_id)
  return { id: nb.id, title: nb.title, level: nb.level, isOwner: nb.owner_id === me.id, owner: owner ?? { id: nb.owner_id, name: 'Unbekannt', email: null }, shares: sharesOf(db, nb.id) }
}

export const getShares = (db, me, id) => details(db, need(db, me, id, 'manage'), me)

// Wem man etwas freigeben kann: aktive Konten und die eigenen Entra-Gruppen
export function people(db, me) {
  return {
    users: db.prepare("SELECT id, name, email FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE").all(),
    groups: [...me.groups].sort((a, b) => a.localeCompare(b, 'de')),
  }
}

// Wer in einem Notizbuch zuständig sein kann: aktive Konten mit Zugriff, über Gruppen nach ihrem letzten Anmelden.
// label ist im Notizbuch eindeutig, bei gleichem Namen mit Mailadresse
export function members(db, me, id) {
  const nb = need(db, me, id, 'edit')
  const list = db.prepare("SELECT id, name, email, groups FROM users WHERE status = 'active' ORDER BY name COLLATE NOCASE, id").all()
    .filter((u) => levelOf(db, { id: u.id, groups: json(u.groups) ?? [] }, nb))
  const same = (u) => list.filter((x) => x.name.toLowerCase() === u.name.toLowerCase()).length > 1
  return { members: list.map((u) => ({ id: u.id, name: u.name, label: same(u) ? `${u.name} (${u.email ?? u.id.slice(0, 8)})` : u.name })) }
}

export function seen(db, me, { items }) {
  if (!Array.isArray(items) || items.length > 200 || !items.every((i) => isObject(i) && ['notebook', 'node', 'at'].every((k) => text(100)(i[k])))) throw bad('Ungültige Liste')
  tx(db, () => markSeen(db, me, items))
  poke('status')
}

const activeUser = (db, id) => {
  const u = typeof id === 'string' && db.prepare("SELECT id, name FROM users WHERE id = ? AND status = 'active'").get(id)
  if (!u) throw bad('Diese Person hat kein aktives Konto.')
  return u
}

// level null entfernt die Freigabe
export function setShare(db, me, id, { kind, subject, level }) {
  return tx(db, () => {
    const nb = need(db, me, id, 'manage')
    if (!['user', 'group'].includes(kind) || typeof subject !== 'string' || !subject || subject.length > 256) throw bad('Ungültige Freigabe')
    if (level !== null && !Object.hasOwn(LEVELS, level ?? '')) throw bad('Ungültiges Recht')
    const old = sharesOf(db, id).find((s) => s.kind === kind && s.subject === subject)
    if (level === null) {
      if (old) {
        db.prepare('DELETE FROM shares WHERE notebook_id = ? AND kind = ? AND subject = ?').run(id, kind, subject)
        audit(db, me, 'notebook.share', nb.title, `${old.name}: ${LEVEL_NAMES[old.level]} entzogen`)
      }
    } else {
      if (kind === 'user' && subject === nb.owner_id) throw bad('Der Inhaber hat immer alle Rechte.')
      // Neue Freigabe nur an aktive Konten und eigene Gruppen; eine vorhandene lässt sich immer ändern
      const name = old?.name ?? (kind === 'user' ? activeUser(db, subject).name : subject)
      if (!old && kind === 'group' && !me.groups.includes(subject)) throw bad('Du kannst nur Gruppen freigeben, in denen du selbst bist.')
      if (old?.level !== level) {
        db.prepare('INSERT INTO shares (notebook_id, kind, subject, level) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET level = excluded.level').run(id, kind, subject, level)
        audit(db, me, 'notebook.share', nb.title, `${name}${kind === 'group' ? ' (Gruppe)' : ''}: ${old ? `${LEVEL_NAMES[old.level]} → ` : ''}${LEVEL_NAMES[level]}`)
      }
    }
    poke('status')
    // Wer sich selbst das Recht nimmt, sieht die Freigaben danach nicht mehr
    const mine = levelOf(db, me, nb)
    return mine === 'manage' ? details(db, { ...nb, level: mine }, me) : { id, level: mine, shares: null }
  })
}

// Inhaber oder Server-Admin (z. B. wenn jemand ausscheidet). Der bisherige Inhaber behält "Verwalten"
export function setOwner(db, me, id, userId, { asAdmin = false } = {}) {
  tx(db, () => {
    const nb = row(db, id)
    if (!nb || nb.ended_at) throw new HttpError(404, 'Dieses Notizbuch gibt es nicht mehr.')
    if (!asAdmin && nb.owner_id !== me.id) throw new HttpError(403, 'Nur der Inhaber kann das Notizbuch übertragen.', { code: 'level' })
    const next = activeUser(db, userId)
    if (next.id === nb.owner_id) return
    const before = db.prepare('SELECT name FROM users WHERE id = ?').get(nb.owner_id)?.name ?? 'Unbekannt'
    db.prepare('UPDATE notebooks SET owner_id = ? WHERE id = ?').run(next.id, id)
    db.prepare("DELETE FROM shares WHERE notebook_id = ? AND kind = 'user' AND subject = ?").run(id, next.id)
    db.prepare("INSERT INTO shares (notebook_id, kind, subject, level) VALUES (?, 'user', ?, 'manage') ON CONFLICT DO UPDATE SET level = 'manage'").run(id, nb.owner_id)
    audit(db, me, 'notebook.owner', nb.title, `Inhaber: ${before} → ${next.name}`)
    poke('status')
  })
}

// Für Server-Admins: Namen, Inhaber und Rechte, keine Inhalte
export const adminNotebooks = (db) => list(db).map((nb) => ({ id: nb.id, title: nb.title, owner: { id: nb.owner_id, name: nb.ownerName ?? 'Unbekannt' }, createdAt: nb.created_at, shares: sharesOf(db, nb.id) }))

// ---------- Abgleich: lesen ----------

const json = (v) => (v == null ? null : JSON.parse(v))
const outNode = (n, t) =>
  n.gone
    ? { id: n.id, rev: n.rev, gone: true }
    : {
        id: n.id, rev: n.rev, kind: n.kind, parent_id: n.parent_id, title: n.title, icon: n.icon, color: n.color, cover: n.cover, locked: n.locked, template: n.template,
        props: json(n.props), config: json(n.config), sort: n.sort, deleted_at: n.deleted_at, created_at: n.created_at, body: n.body, bodyRev: n.body_rev, by: n.byName ?? null,
        // current: body entspricht diesem Stand des gemeinsamen Textes
        ...(t && { text: { seed: t.seed, seq: t.seq, state: b64(t.state), current: t.body_seq === t.seq } }),
      }

export function pull(db, me, id, since = '0') {
  return tx(db, () => {
    const nb = need(db, me, id)
    const from = revOf(db, nb, since)
    const load = (sql) => db.prepare(`${sql} WHERE notebook_id = ? AND rev > ? ORDER BY rev LIMIT ?`).all(id, from, PULL.rows)
    const nodes = load('SELECT nodes.*, (SELECT name FROM users WHERE users.id = nodes.updated_by) AS byName FROM nodes')
    const activity = load('SELECT * FROM activity')
    const files = load('SELECT path, rev, hash, size FROM files')
    // Abschneiden nur zwischen zwei Nummern, sonst ginge beim nächsten Mal etwas verloren
    let to = nb.rev
    for (const rows of [nodes, activity, files]) if (rows.length === PULL.rows) to = Math.min(to, rows.at(-1).rev)
    const texts = new Map()
    let size = 0
    for (const n of nodes) {
      const t = !n.gone && getText(db, id, n.id)
      if (t) texts.set(n.id, t)
      size += n.body.length + (n.props?.length ?? 0) + (n.config?.length ?? 0) + (t ? t.state.length * 1.4 : 0)
      if (size > PULL.bytes && n !== nodes[0]) {
        to = Math.min(to, n.rev - 1)
        break
      }
    }
    const upTo = (rows) => rows.filter((r) => r.rev <= to)
    return {
      cursor: cursorAt(db, id, to),
      more: to < nb.rev,
      level: nb.level,
      nodes: upTo(nodes).map((n) => outNode(n, texts.get(n.id))),
      // mine: eigene Einträge zeigt die App ohne Namen
      activity: upTo(activity).map((a) => (a.gone ? { id: a.id, gone: true } : { id: a.id, node_id: a.node_id, kind: a.kind, text: a.text, created_at: a.created_at, author: a.author, mine: a.author_id === me.id })),
      files: upTo(files).map(({ path, hash, size }) => ({ path, hash, size })),
    }
  })
}

// ---------- Abgleich: schreiben ----------

const text = (max) => (v) => typeof v === 'string' && v.length <= max
const orNull = (check) => (v) => v === null || check(v)
const flag = (v) => v === 0 || v === 1
const FIELDS = {
  title: text(1000), icon: orNull(text(200)), color: orNull(text(200)), cover: orNull(text(500)), locked: flag, template: flag,
  sort: Number.isFinite, deleted_at: orNull(text(40)), parent_id: orNull((v) => typeof v === 'string' && ID.test(v)),
}
// Reihenfolge, Ort und Papierkorb des Notizbuchs selbst bestimmt jede Person bei sich
const ROOT_FIELDS = ['title', 'icon', 'color', 'cover']
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Je Schlüssel gewinnt die letzte Änderung; null entfernt ihn. So bleiben gleichzeitige Änderungen an verschiedenen Feldern erhalten
function merge(stored, patch) {
  const out = new Map(Object.entries(json(stored) ?? {}))
  for (const [k, v] of Object.entries(patch)) v === null ? out.delete(k) : out.set(k, v)
  const result = JSON.stringify(Object.fromEntries(out))
  if (result.length > MAX_JSON) throw bad('Die Angaben eines Eintrags sind zu groß')
  return result
}

function checkOp(op, id) {
  if (!isObject(op) || typeof op.id !== 'string' || !ID.test(op.id)) throw bad('Ungültige Änderung')
  if (op.gone) return
  const set = op.set ?? {}
  if (!isObject(set)) throw bad('Ungültige Felder')
  for (const [k, v] of Object.entries(set)) {
    if (['props', 'config'].includes(k)) {
      if (!isObject(v)) throw bad(`Ungültiger Wert für ${k}`)
    } else if (!Object.hasOwn(FIELDS, k) || !FIELDS[k](v)) throw bad(`Ungültiger Wert für ${k}`)
    if (op.id === id && !ROOT_FIELDS.includes(k) && k !== 'config') throw bad(`${k} gehört nicht zum geteilten Notizbuch`)
  }
  if (op.body !== undefined && !text(MAX_BODY)(op.body)) throw bad('Der Text eines Eintrags ist zu groß (höchstens 8 MB)')
  if (op.base !== undefined && op.base !== null && !Number.isSafeInteger(op.base)) throw bad('Ungültiger Stand des Textes')
  if (op.text !== undefined) {
    if (!isObject(op.text) || op.body === undefined || !Number.isSafeInteger(op.text.seq)) throw bad('Ungültiger gemeinsamer Text')
    checkSeed(op.text.seed)
    bytes(op.text.update)
    bytes(op.text.sv)
  }
}

// Meldet { id, rev, bodyRev, conflict?, reset? }. conflict: jemand anderes hat den Text geändert, deiner wurde nicht übernommen.
// reset: Felder, die der Server anders gesetzt hat und die App übernehmen muss
function applyOp(db, me, nb, op, device) {
  const find = (nodeId) => db.prepare('SELECT * FROM nodes WHERE notebook_id = ? AND id = ?').get(nb.id, nodeId)
  const isRoot = op.id === nb.id
  const old = find(op.id)
  if (op.gone) {
    if (isRoot) throw bad('Das Notizbuch selbst lässt sich so nicht entfernen')
    if (!old || old.gone) return { id: op.id, rev: old?.rev ?? nb.rev, bodyRev: old?.body_rev ?? 0 }
    const rev = bump(db, nb.id)
    db.prepare('UPDATE nodes SET gone = 1, rev = ?, updated_by = ? WHERE notebook_id = ? AND id = ?').run(rev, me.id, nb.id, op.id)
    return { id: op.id, rev, bodyRev: old.body_rev }
  }
  if (!old && !(isRoot ? op.kind === 'notebook' : KINDS.includes(op.kind))) throw bad('Ungültige Art des Eintrags')
  if (old && op.kind && op.kind !== old.kind) throw bad('Die Art eines Eintrags lässt sich nicht ändern')

  const set = { ...op.set }
  const reset = {}
  const n = old ? { ...old } : {
    notebook_id: nb.id, id: op.id, kind: op.kind, parent_id: isRoot ? null : nb.id, title: '', icon: null, color: null, cover: null, locked: 0, template: 0,
    props: null, config: null, sort: 0, deleted_at: null, created_at: text(40)(op.created_at) ? op.created_at : now(), body: '', body_rev: 0, body_base: null, body_device: null, authors: '[]',
  }

  if (!isRoot) {
    const wanted = 'parent_id' in set ? set.parent_id : n.parent_id
    let parent = wanted && find(wanted)
    // Im Kreis (zwei haben gleichzeitig verschoben) oder unbekannt: am bisherigen Ort lassen
    for (let p = parent, i = 0; p && parent; p = p.parent_id && find(p.parent_id)) if (p.id === op.id || ++i > 100) parent = null
    if (!parent) parent = (n.parent_id !== wanted && find(n.parent_id)) || find(nb.id)
    if (!parent) throw bad('Das Notizbuch muss zuerst übertragen werden')
    if (parent.id !== wanted) reset.parent_id = parent.id
    set.parent_id = parent.id
    // Wer unter einem entfernten Eintrag schreibt, holt ihn zurück
    for (let p = parent; p; p = p.parent_id && find(p.parent_id)) {
      if (p.gone) db.prepare('UPDATE nodes SET gone = 0, rev = ?, updated_by = ? WHERE notebook_id = ? AND id = ?').run(bump(db, nb.id), me.id, nb.id, p.id)
    }
  }
  if (set.config) {
    // Die nächste Nummer wird nie kleiner, sonst gäbe es Nummern doppelt
    const before = json(n.config)?.nextNr
    if (Number.isSafeInteger(before) && 'nextNr' in set.config && !(set.config.nextNr >= before)) {
      set.config = { ...set.config, nextNr: before }
      reset.config = { nextNr: before }
    }
  }
  for (const k of ['props', 'config']) if (set[k]) set[k] = merge(n[k], set[k])
  Object.assign(n, set)

  // Zwei haben offline dieselbe LOP-Nummer vergeben: wer später kommt, bekommt die nächste freie
  const nr = n.kind === 'row' ? json(n.props)?.nr : null
  if (Number.isSafeInteger(nr) && (!old || old.gone || json(old.props)?.nr !== nr || old.parent_id !== n.parent_id)) {
    const list = find(n.parent_id)
    const used = db.prepare("SELECT json_extract(props, '$.nr') AS nr FROM nodes WHERE notebook_id = ? AND parent_id = ? AND id <> ? AND kind = 'row' AND gone = 0 AND props IS NOT NULL").all(nb.id, n.parent_id, n.id).map((r) => r.nr).filter(Number.isSafeInteger)
    const config = json(list.config) ?? {}
    let free = nr
    if (used.includes(nr)) {
      free = Math.max(config.nextNr ?? 1, ...used.map((x) => x + 1))
      n.props = merge(n.props, { nr: free })
      reset.props = { nr: free }
    }
    if (list.kind === 'database' && (config.nextNr ?? 1) <= free) {
      db.prepare('UPDATE nodes SET config = ?, rev = ?, updated_by = ? WHERE notebook_id = ? AND id = ?').run(merge(list.config, { nextNr: free + 1 }), bump(db, nb.id), me.id, nb.id, list.id)
    }
  }

  let conflict = false
  let shared = null
  let known = getText(db, nb.id, op.id)
  if (old?.gone && known && op.body !== undefined && op.base === n.body_rev) {
    dropText(db, nb.id, op.id) // zurückgeholt: der Text beginnt neu
    known = undefined
  }
  if (op.text) {
    const [seed, update] = [op.text.seed, bytes(op.text.update)]
    // Ein neuer gemeinsamer Text entsteht nur aus dem Stand, der hier gespeichert ist
    if (known ? known.seed !== seed : old && (op.base ?? null) !== n.body_rev) conflict = true
    else {
      const [t, changed] = addUpdate(db, me, nb.id, op.id, seed, update)
      // Nur wer alle Änderungen kannte, schickt auch das richtige Markdown dazu
      const current = !known || op.text.seq === known.seq
      shared = { seq: t.seq, current, ...(!current && { update: b64(missing(t.state, bytes(op.text.sv))) }) }
      if (changed) poke(roomKey(nb.id, op.id))
      if (current) {
        if (op.body !== n.body) {
          n.authors = keepVersion(db, nb.id, n, JSON.parse(t.writers))
          // Nur das Markdown ist anders, am Text hat niemand geschrieben: dafür steht, wer es schickt
          if (!changed && t.writers === '[]') wrote(db, me, nb.id, op.id, seed, t.seq)
          Object.assign(n, { body: op.body, body_base: null, body_device: device, newBody: true })
        }
        db.prepare("UPDATE texts SET body_seq = seq, sent_seq = seq, writers = '[]' WHERE notebook_id = ? AND node_id = ?").run(nb.id, op.id)
      }
      // Nichts Neues: keine neue Nummer, sonst holen alle den Eintrag noch einmal
      if (old && !changed && !n.newBody && !old.gone && !Object.keys(op.set ?? {}).length && known?.body_seq === known?.seq) return { id: n.id, rev: n.rev, bodyRev: n.body_rev, text: shared }
    }
  } else if (known && op.body !== undefined && op.body !== n.body && !(op.body.startsWith(CANVAS) !== n.body.startsWith(CANVAS) && op.base === n.body_rev && known.body_seq === known.seq)) {
    conflict = true // gemeinsamer Text: einfach ersetzen darf ihn nur, wer die Seite zur freien oder wieder zur normalen macht
  } else if (op.body !== undefined && op.body !== n.body) {
    const base = op.base ?? null
    // Ging nur die Antwort verloren, kommt der Text vom selben PC noch einmal mit demselben alten Stand: kein Konflikt
    const retry = !!device && n.body_device === device && n.body_base === base
    if (n.body_rev && base !== n.body_rev && !retry) conflict = true
    else {
      if (old) n.authors = keepVersion(db, nb.id, n, [me.name])
      else n.authors = JSON.stringify([me.name])
      Object.assign(n, { body: op.body, body_base: base, body_device: device, newBody: true, plain: true })
      if (known) (dropText(db, nb.id, op.id), poke(roomKey(nb.id, op.id)))
    }
  }
  const rev = bump(db, nb.id)
  db.prepare(`INSERT OR REPLACE INTO nodes (notebook_id, id, rev, gone, kind, parent_id, title, icon, color, cover, locked, template, props, config, sort, deleted_at, created_at, body, body_rev, body_base, body_device, updated_by, authors)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(nb.id, n.id, rev, n.kind, n.parent_id, n.title, n.icon, n.color, n.cover, n.locked, n.template, n.props, n.config, n.sort, n.deleted_at, n.created_at, n.body, n.newBody || !old ? rev : n.body_rev, n.body_base, n.body_device, me.id, n.authors)
  if (n.plain) wrote(db, me, nb.id, n.id, '', rev)
  if (!old) {
    // Aus einem anderen Team-Notizbuch hierher gezogen: wer dort geschrieben hat, hat auch diesen Text geschrieben
    for (const e of db.prepare('SELECT * FROM editors WHERE node_id = ? AND notebook_id <> ? AND user_id <> ?').all(n.id, nb.id, me.id)) {
      const from = row(db, e.notebook_id)
      if (from && levelOf(db, me, from)) wrote(db, { id: e.user_id, name: e.name }, nb.id, n.id, '', rev)
    }
  }
  if (n.kind === 'row') {
    trackAssigned(db, me, nb.id, n.id, old && !old.gone ? assignedIds(old.props) : new Set(), assignedIds(n.props), (who) => {
      const u = db.prepare("SELECT id, groups FROM users WHERE id = ? AND status = 'active'").get(who)
      return !!u && !!levelOf(db, { id: u.id, groups: json(u.groups) ?? [] }, nb)
    })
  }
  if (isRoot && 'title' in set) db.prepare('UPDATE notebooks SET title = ? WHERE id = ?').run(n.title, nb.id)
  const out = { id: n.id, rev, bodyRev: n.newBody || !old ? rev : n.body_rev }
  if (conflict) out.conflict = true
  if (shared) out.text = shared
  if (Object.keys(reset).length) out.reset = reset
  return out
}

// Alles oder nichts je Aufruf. Verlaufseinträge: eigene darf jeder wieder entfernen, fremde nur mit "Verwalten" (kept nennt die übrigen)
export function push(db, me, id, { sync, device = null, ops = [], add = [], remove = [] }) {
  if (sync !== SYNC) throw new HttpError(426, 'Diese Nexora-Version ist zu alt für den Team-Server. Bitte aktualisiere Nexora auf diesem PC.', { code: 'update_required' })
  if (![ops, add, remove].every(Array.isArray) || ops.length + add.length + remove.length > MAX_OPS) throw bad(`Höchstens ${MAX_OPS} Änderungen je Aufruf`)
  if (device !== null && !text(64)(device)) throw bad('Ungültige Gerätekennung')
  for (const op of ops) checkOp(op, id)
  return tx(db, () => {
    const nb = need(db, me, id, 'edit')
    const results = ops.map((op) => applyOp(db, me, nb, op, device))
    const entry = (aid) => db.prepare('SELECT * FROM activity WHERE notebook_id = ? AND id = ?').get(id, aid)
    for (const a of add) {
      if (!isObject(a) || !text(128)(a.id) || !a.id || !['change', 'comment'].includes(a.kind) || !text(200_000)(a.text) || !text(40)(a.created_at) || !text(64)(a.node_id)) throw bad('Ungültiger Verlaufseintrag')
      const old = entry(a.id)
      if (old && !old.gone) continue
      if (!db.prepare('SELECT 1 FROM nodes WHERE notebook_id = ? AND id = ?').get(id, a.node_id)) throw bad('Der Eintrag zum Verlauf fehlt')
      // Holt jemand einen entfernten Kommentar zurück, bleibt der ursprüngliche Name stehen
      db.prepare('INSERT OR REPLACE INTO activity (notebook_id, id, rev, gone, node_id, kind, text, created_at, author_id, author) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)')
        .run(id, a.id, bump(db, id), a.node_id, a.kind, a.text, a.created_at, old?.author_id ?? me.id, old?.author ?? me.name)
    }
    const kept = []
    for (const aid of remove) {
      const old = typeof aid === 'string' && entry(aid)
      if (!old || old.gone) continue
      if (old.author_id !== me.id && nb.level !== 'manage') {
        kept.push({ id: old.id, node_id: old.node_id, kind: old.kind, text: old.text, created_at: old.created_at, author: old.author })
        continue
      }
      db.prepare('UPDATE activity SET gone = 1, rev = ? WHERE notebook_id = ? AND id = ?').run(bump(db, id), id, aid)
    }
    return { results, kept }
  })
}

// ---------- Dateien ----------

// Nur die beiden Orte, die Nexora benutzt; Namen wie in attach.rs (clean_name), kein Pfad und nichts, was Windows anders liest
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const IMAGE = new RegExp(`^bilder/${UUID}\\.(png|jpe?g|gif|webp|svg)$`)
const ATTACHMENT = new RegExp(`^anhaenge/${UUID}/([^<>:"/\\\\|?*\\[\\]\\x00-\\x1f\\x7f]{1,200})$`)
export function checkPath(path) {
  const name = ATTACHMENT.exec(path ?? '')?.[1]
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i
  if (!IMAGE.test(path ?? '') && !(name && !/^ |[. ]$/.test(name) && !reserved.test(name))) throw bad('Ungültiger Dateipfad')
  return path
}

export function fileInfo(db, me, id, path, level = 'read') {
  need(db, me, id, level)
  return db.prepare('SELECT path, hash, size FROM files WHERE notebook_id = ? AND path = ?').get(id, checkPath(path))
}

// base: Prüfwert der Fassung, die der PC zuletzt kannte. Das Recht wird nach dem Hochladen noch einmal geprüft
export function putFile(db, me, id, path, { hash, size, base }) {
  return tx(db, () => {
    const old = fileInfo(db, me, id, path, 'edit')
    if (old?.hash === hash) return { path, hash, size }
    if (old && old.hash !== base) throw new HttpError(409, 'Diese Datei hat jemand anderes geändert.', { code: 'file_changed', hash: old.hash })
    db.prepare('INSERT OR REPLACE INTO files (notebook_id, path, rev, hash, size) VALUES (?, ?, ?, ?, ?)').run(id, path, bump(db, id), hash, size)
    return { path, hash, size }
  })
}

// Auf dem Server gelöscht (storage.js): bleibt als Eintrag mit leerem Prüfwert, damit die PCs davon erfahren
export function dropFile(db, id, path, hash) {
  db.prepare("UPDATE files SET hash = '', size = 0, rev = ? WHERE notebook_id = ? AND path = ? AND hash = ?").run(bump(db, id), id, path, hash)
}

// ---------- „Wird bearbeitet von …“ ----------

const HOLD = 45_000
const editing = new Map() // "<Notizbuch>/<Seite>" → { user, device, name, until }; nur im Speicher, läuft von selbst ab

// Die App meldet sich alle 15 s; gehört die Seite gerade jemand anderem, nennt die Antwort den Namen
// check fragt nur, ohne die Seite zu belegen
export function holdPage(db, me, id, { node, device, release = false, check = false }, time = Date.now()) {
  need(db, me, id, 'edit')
  if (!text(64)(node) || !text(64)(device)) throw bad('Ungültige Seite')
  for (const [k, h] of editing) if (h.until < time) editing.delete(k)
  const key = `${id}/${node}`
  const held = editing.get(key)
  const mine = held?.user === me.id && held.device === device
  if (release) {
    if (mine) editing.delete(key)
    return { holder: null }
  }
  if (held && !mine) return { holder: held.name }
  if (check) return { holder: null }
  if (!db.prepare('SELECT 1 FROM nodes WHERE notebook_id = ? AND id = ?').get(id, node)) return { holder: null }
  editing.set(key, { user: me.id, device, name: me.name, until: time + HOLD })
  return { holder: null }
}

// ---------- Gemeinsam schreiben ----------

const CARET = 45_000
const PUBLISH = 4_000
const roomKey = (id, node) => `text:${id}/${node}`
const rooms = new Map() // roomKey → { version, carets: Map("Person/Sitzung" → { user, name, caret, until }) }; nur im Speicher
const publishing = new Map() // roomKey → Timer

function carets(key, time = Date.now()) {
  const room = rooms.get(key)
  if (!room) return { version: 0, list: [] }
  for (const [k, c] of room.carets) if (c.until < time) (room.carets.delete(k), room.version++)
  return { version: room.version, list: [...room.carets].map(([k, c]) => ({ key: k, user: c.user, name: c.name, caret: c.caret })) }
}

function setCaret(key, me, session, caret) {
  if (caret !== null && (!isObject(caret) || JSON.stringify(caret).length > 2000)) throw bad('Ungültige Schreibmarke')
  const mine = `${me.id}/${session}`
  const room = rooms.get(key) ?? { version: 1, carets: new Map() }
  if (caret === null && !room.carets.has(mine)) return
  // Name und Person kommen aus der Anmeldung, nie aus der Anfrage
  caret === null ? room.carets.delete(mine) : room.carets.set(mine, { user: me.id, name: me.name, caret, until: Date.now() + CARET })
  room.version++
  rooms.set(key, room)
  poke(key)
}

// Wer die Seite nicht offen hat, erfährt gebündelt davon: nach einer kurzen Pause bekommt der Eintrag eine neue Nummer
function publishSoon(db, id, node) {
  const key = roomKey(id, node)
  if (publishing.has(key)) return
  const timer = setTimeout(() => (publishing.delete(key), publishTexts(db, id, node)), PUBLISH)
  timer.unref()
  publishing.set(key, timer)
}
// Ohne id alle: beim Start, falls der Server dazwischen beendet wurde
export function publishTexts(db, id = null, node = null) {
  if (!db.isOpen) return
  tx(db, () => {
    for (const t of db.prepare('SELECT t.notebook_id, t.node_id FROM texts t JOIN nodes n ON n.notebook_id = t.notebook_id AND n.id = t.node_id WHERE t.sent_seq < t.seq AND (?1 IS NULL OR (t.notebook_id = ?1 AND t.node_id = ?2))').all(id, node)) {
      db.prepare('UPDATE nodes SET rev = ? WHERE notebook_id = ? AND id = ?').run(bump(db, t.notebook_id), t.notebook_id, t.node_id)
      db.prepare('UPDATE texts SET sent_seq = seq WHERE notebook_id = ? AND node_id = ?').run(t.notebook_id, t.node_id)
    }
    cleanVersions(db)
  })
}

// Sendet (update, caret) und holt, was fehlt. Mit wait bleibt die Anfrage offen, bis sich etwas ändert.
// Lesende bekommen den Text und die Schreibmarken der anderen, tauchen selbst aber nie auf
export function live(db, who, id, body, { res, check }) {
  const { node, session, seed, base = null, seq = 0, update = '', sv = '', caret, version = 0, wait = 0 } = body
  if (body.sync !== SYNC) throw new HttpError(426, 'Diese Nexora-Version ist zu alt für den Team-Server. Bitte aktualisiere Nexora auf diesem PC.', { code: 'update_required' })
  if (!text(64)(node) || !text(64)(session) || !session || !Number.isSafeInteger(seq) || !Number.isSafeInteger(version)) throw bad('Ungültige Seite')
  checkSeed(seed)
  const [change, have] = [bytes(update), bytes(sv)]
  const key = roomKey(id, node)
  const replaced = () => new HttpError(409, 'Dieser Text wurde durch einen anderen ersetzt.', { code: 'text_replaced' })
  const page = () => {
    const n = db.prepare('SELECT * FROM nodes WHERE notebook_id = ? AND id = ?').get(id, node)
    if (!n || n.gone) throw new HttpError(404, 'Diese Seite gibt es nicht mehr.', { code: 'page_gone' })
    return n
  }
  let me = who
  tx(db, () => {
    need(db, me, id, change.length || caret ? 'edit' : 'read')
    const n = page()
    const t = getText(db, id, node)
    if (t ? t.seed !== seed : base !== n.body_rev) throw replaced()
    if (change.length && addUpdate(db, me, id, node, seed, change)[1]) {
      poke(key)
      publishSoon(db, id, node)
    }
  })
  if (caret !== undefined) setCaret(key, me, session, caret)
  return until(key, {
    wait, res,
    check: async () => (me = await check()),
    ready: (timeUp) => {
      const nb = need(db, me, id)
      page()
      const t = getText(db, id, node)
      if (t ? t.seed !== seed : seq > 0) throw replaced()
      const c = carets(key)
      if (!timeUp && (t?.seq ?? 0) <= seq && c.version === version) return undefined
      return {
        level: nb.level, seq: t?.seq ?? 0, version: c.version, carets: c.list.filter((x) => x.key !== `${me.id}/${session}`).map(({ key: k, ...x }) => ({ id: createHash('sha256').update(k).digest('hex').slice(0, 12), ...x })),
        ...(t && t.seq > seq && { update: b64(missing(t.state, have)) }),
      }
    },
  })
}

// Wer außer mir an der Seite geschrieben hat, für alle mit Zugriff
export const writers = (db, me, id, node) => (need(db, me, id), { writers: otherEditors(db, me, id, node ?? '') })

// Frühere Fassungen einer Seite, für alle mit Zugriff
export const versions = (db, me, id, node) => (need(db, me, id), { versions: listVersions(db, id, node ?? '') })
export function version(db, me, id, number) {
  need(db, me, id)
  const v = oneVersion(db, id, number)
  if (!v) throw new HttpError(404, 'Diese Fassung gibt es nicht mehr.')
  return v
}
