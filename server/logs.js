// Fehler von Server und Apps (ohne Person und Gerät, siehe errorinfo.js) und die Aufbewahrung der Protokolle
import { audit, getSetting, tx } from './db.js'
import { checked, describe } from './errorinfo.js'
import { HttpError } from './errors.js'
import { read } from './settings.js'

const MAX = 500 // verschiedene Fehler je Quelle
const DAY = 24 * 3600e3
const before = (days, now) => new Date(now - days * DAY).toISOString()

function add(db, source, e, now) {
  const at = now.toISOString()
  db.prepare(`INSERT INTO errors (source, area, kind, code, message, place, version, count, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT (source, area, kind, code, message, place, version) DO UPDATE SET count = count + 1, last_at = excluded.last_at`)
    .run(source, e.area, e.kind, e.code, e.message, e.place, e.version, at, at)
  db.prepare('DELETE FROM errors WHERE source = ?1 AND id NOT IN (SELECT id FROM errors WHERE source = ?1 ORDER BY last_at DESC, id DESC LIMIT ?2)').run(source, MAX)
}

// Darf selbst nie scheitern: vielleicht ist gerade die Datenbank das Problem
export function noteError(db, area, error, version = '', now = new Date()) {
  try {
    add(db, 'server', { area, ...describe(error), version }, now)
  } catch (e) {
    console.error('Fehler nicht gespeichert:', e.message)
  }
}

export const SINCE = 'logs.since'
// since: seit wann gesammelt wird. Die App sendet nur Fehler ab dann, auch wenn sie lange ohne Verbindung war
export function errorState(db) {
  const enabled = read(db, 'logs').appErrors
  return enabled ? { enabled, since: getSetting(db, SINCE) } : { enabled }
}

// Von den Apps, nur wenn ein Admin es eingeschaltet hat. Wer es schickt, wird nicht gespeichert
export function takeErrors(db, list, now = new Date()) {
  if (!read(db, 'logs').appErrors) return { enabled: false }
  if (!Array.isArray(list) || list.length > 50) throw new HttpError(400, 'Ungültige Fehlerliste')
  const good = list.map(checked).filter(Boolean)
  tx(db, () => good.forEach((e) => add(db, 'app', e, now)))
  return { enabled: true }
}

export const listErrors = (db) =>
  db.prepare('SELECT id, source, area, kind, code, message, place, version, count, first_at AS firstAt, last_at AS lastAt FROM errors ORDER BY last_at DESC, id DESC').all()

export function clearErrors(db, actor) {
  tx(db, () => {
    const { changes } = db.prepare('DELETE FROM errors').run()
    if (changes) audit(db, actor, 'errors.clear', '', `${changes} verschiedene Fehler gelöscht`)
  })
}

// Wie viele Einträge diese Aufbewahrung löschen würde (0 Tage: unbegrenzt)
export const oldAudit = (db, days, now = new Date()) => (days ? db.prepare('SELECT COUNT(*) AS n FROM audit WHERE at < ?').get(before(days, now)).n : 0)

// Löscht, was nach den gespeicherten Einstellungen zu alt ist. Läuft in der Transaktion des Aufrufers
export function cleanLogs(db, actor = null, now = new Date()) {
  const { auditDays, errorDays } = read(db, 'logs')
  db.prepare('DELETE FROM errors WHERE last_at < ?').run(before(errorDays, now))
  const { changes } = auditDays ? db.prepare('DELETE FROM audit WHERE at < ?').run(before(auditDays, now)) : { changes: 0 }
  if (changes) audit(db, actor, 'audit.cleanup', '', `${changes} Einträge gelöscht, die älter als ${auditDays} Tage waren`)
}

export function startCleaning(db) {
  const run = () => {
    try {
      tx(db, () => cleanLogs(db))
    } catch (e) {
      console.error('Protokolle nicht aufgeräumt:', e.message)
    }
  }
  run()
  const timer = setInterval(run, 3600e3)
  return () => clearInterval(timer)
}

// ---------- Verwaltungsprotokoll: Filter und Export ----------

const AREAS = ['user', 'invite', 'notebook', 'settings', 'backup', 'audit', 'errors']
export const MAX_EXPORT = 50_000

export function auditFilter(query) {
  const where = []
  const args = []
  const area = query.get('area')
  if (AREAS.includes(area)) (where.push('action LIKE ?'), args.push(`${area}.%`))
  const q = (query.get('q') ?? '').trim().slice(0, 100)
  if (q) {
    where.push("(actor LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')")
    args.push(...Array(3).fill(`%${q.replace(/[\\%_]/g, '\\$&')}%`))
  }
  // from einschließlich, to ausschließlich; der Browser rechnet die Tage in seine Zeitzone um
  for (const [key, sign] of [['from', '>='], ['to', '<']]) {
    const v = query.get(key)
    if (!v) continue
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Der Zeitraum ist ungültig.')
    where.push(`at ${sign} ?`)
    args.push(d.toISOString())
  }
  return { where, args }
}

// Excel würde Zellen mit diesen Anfängen als Formel ausführen
const cell = (v) => `"${(/^[\s]*[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`

export function exportAudit(db, actor, query) {
  const { where, args } = auditFilter(query)
  const rows = db.prepare(`SELECT at, actor, action, target, detail FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, MAX_EXPORT + 1)
  const more = rows.length > MAX_EXPORT
  const list = rows.slice(0, MAX_EXPORT)
  audit(db, actor, 'audit.export', '', `${list.length} Einträge als CSV`)
  // Mit BOM und Semikolon öffnet Excel die Datei in Deutschland richtig
  const csv = `﻿${[['Zeit (UTC)', 'Person', 'Aktion', 'Ziel', 'Einzelheiten'], ...list.map((e) => [e.at, e.actor, e.action, e.target, e.detail])].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`
  return { csv, count: list.length, more }
}
