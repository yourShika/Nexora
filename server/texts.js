// Gemeinsame Texte (Yjs). Änderungen mehrerer Personen lassen sich in jeder Reihenfolge und beliebig oft zusammenführen.
// Der Server kennt den Editor nicht: das Markdown (nodes.body) schickt eine App mit, die alle Änderungen bis seq kennt.
// seed ist der Prüfwert des Ausgangsstands. Jede App erzeugt ihn aus demselben Markdown gleich; passt er nicht,
// gehören die Änderungen zu einem anderen Text und würden ihn verdoppeln
import * as Y from 'yjs'
import { HttpError } from './errors.js'

const MAX_STATE = 24 * 1024 * 1024
const VERSION_GAP = 10 * 60e3
const KEEP = 90 * 864e5
const bad = (message) => new HttpError(400, message)

export const b64 = (bytes) => Buffer.from(bytes).toString('base64')
export function bytes(text) {
  if (typeof text !== 'string' || text.length > MAX_STATE * 1.4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw bad('Ungültige Textdaten')
  return Buffer.from(text, 'base64')
}
export const checkSeed = (seed) => {
  if (typeof seed !== 'string' || !/^[0-9a-f]{32}$/.test(seed)) throw bad('Ungültiger Ausgangsstand')
  return seed
}

export const getText = (db, id, node) => db.prepare('SELECT * FROM texts WHERE notebook_id = ? AND node_id = ?').get(id, node)
export const dropText = (db, id, node) => db.prepare('DELETE FROM texts WHERE notebook_id = ? AND node_id = ?').run(id, node)

function merge(list) {
  try {
    // Einmal wirklich öffnen: Beschädigtes darf nie in den gemeinsamen Stand
    const doc = new Y.Doc()
    for (const part of list) Y.applyUpdate(doc, part)
    const state = Y.encodeStateAsUpdate(doc)
    doc.destroy()
    if (state.length > MAX_STATE) throw bad('Der Text ist zu groß für gemeinsames Bearbeiten')
    return Buffer.from(state)
  } catch (e) {
    throw e instanceof HttpError ? e : bad('Ungültige Textänderung')
  }
}

// Was dem Absender fehlt (sv = sein Stand)
export function missing(state, sv) {
  try {
    return Y.diffUpdate(state, sv?.length ? sv : Y.encodeStateVector(new Y.Doc()))
  } catch {
    throw bad('Ungültiger Stand des Textes')
  }
}

// Führt eine Änderung zusammen und merkt sich, wer beigetragen hat. Gibt [Text, hat sich etwas geändert] zurück
export function addUpdate(db, me, id, node, seed, update) {
  const old = getText(db, id, node)
  if (!update.length && old) return [old, false]
  const state = merge(old ? [old.state, update] : [update])
  if (old && state.equals(Buffer.from(old.state))) return [old, false]
  const writers = addName(old?.writers, me)
  db.prepare(`INSERT INTO texts (notebook_id, node_id, seed, seq, body_seq, sent_seq, state, writers) VALUES (?, ?, ?, 1, 0, 0, ?, ?)
    ON CONFLICT (notebook_id, node_id) DO UPDATE SET seq = seq + 1, state = excluded.state, writers = excluded.writers`).run(id, node, seed, state, writers)
  const t = getText(db, id, node)
  wrote(db, me, id, node, seed, t.seq)
  return [t, true]
}

// Bei jedem angenommenen Beitrag, nie anhand des mitgeschickten Markdowns: das kann der Server nicht prüfen
export const wrote = (db, me, id, node, seed, pos) =>
  db.prepare('INSERT OR REPLACE INTO editors (notebook_id, node_id, user_id, name, at, seed, pos) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, node, me.id, me.name, new Date().toISOString(), seed, pos)
export const otherEditors = (db, me, id, node) =>
  db.prepare('SELECT user_id AS id, name, at, seed, pos FROM editors WHERE notebook_id = ? AND node_id = ? AND user_id <> ? ORDER BY at DESC, user_id').all(id, node, me.id)

const addName = (list, me) => {
  const names = JSON.parse(list ?? '[]')
  return JSON.stringify(names.includes(me.name) ? names : [...names, me.name])
}

// ---------- Frühere Fassungen ----------

// Vor dem neuen Text den alten sichern, höchstens alle 10 Minuten je Seite, mit den Namen aller, die seit der letzten
// Fassung daran geschrieben haben. authors (am Eintrag) gehört zum gespeicherten Text, writers zu noch nicht gespeicherten Änderungen
export function keepVersion(db, id, node, writers, time = Date.now()) {
  if (!node.body) return JSON.stringify(writers)
  const last = db.prepare('SELECT MAX(created_at) AS at FROM versions WHERE notebook_id = ? AND node_id = ?').get(id, node.id).at
  const authors = JSON.parse(node.authors ?? '[]')
  if (last && time - Date.parse(last) < VERSION_GAP) return JSON.stringify([...new Set([...authors, ...writers])])
  db.prepare('INSERT INTO versions (notebook_id, node_id, title, body, authors, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, node.id, node.title, node.body, JSON.stringify(authors), new Date(time).toISOString())
  return JSON.stringify(writers)
}

export const cleanVersions = (db, time = Date.now()) => db.prepare('DELETE FROM versions WHERE created_at < ?').run(new Date(time - KEEP).toISOString())

// Ohne Text: den holt die App erst für die ausgewählte Fassung
export const listVersions = (db, id, node) =>
  db.prepare('SELECT id, title, authors, created_at FROM versions WHERE notebook_id = ? AND node_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 200')
    .all(id, node, new Date(Date.now() - KEEP).toISOString()).map((v) => ({ ...v, authors: JSON.parse(v.authors) }))
export const oneVersion = (db, id, version) => db.prepare('SELECT id, node_id, title, body, created_at FROM versions WHERE notebook_id = ? AND id = ?').get(id, Number(version) || 0)
