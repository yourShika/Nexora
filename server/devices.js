// Angemeldete Desktop-Apps. Jede Anmeldung hat eine eigene Kennung, die die App bei jeder Anfrage mitschickt (team.rs).
// Gespeichert werden PC-Name, Version und Zeiten, keine IP-Adresse. Abgemeldete bleiben ohne Name und Version stehen,
// sonst käme dieselbe Anmeldung einfach wieder herein.
// Schützt nicht vor einer manipulierten App, die die Kennung weglässt: dafür gibt es das Sperren des Kontos
import { audit, tx } from './db.js'
import { HttpError } from './errors.js'
import { poke } from './live.js'

const FRESH = 60_000 // höchstens einmal je Minute schreiben
const COLUMNS = 'd.id, d.name, d.version, d.first_seen AS firstSeen, d.last_seen AS lastSeen'

// Angaben aus den Kopfzeilen oder null (Browser und Apps vor 0.63.0)
export function deviceOf(headers) {
  const id = headers['x-nexora-device']
  if (!/^[\w-]{20,64}$/.test(id ?? '')) return null
  let name = ''
  try {
    name = decodeURIComponent(headers['x-nexora-name'] ?? '').replace(/\p{C}/gu, '').trim().slice(0, 64)
  } catch {
    // unlesbarer Name: bleibt leer
  }
  const version = headers['x-nexora-version'] ?? ''
  return { id, name, version: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : '' }
}

// Vor allem anderen: eine abgemeldete App kommt nicht weiter, auch mit gültigem Token
export function checkDevice(db, userId, device) {
  if (device && db.prepare('SELECT ended_at FROM devices WHERE user_id = ? AND id = ?').get(userId, device.id)?.ended_at) {
    throw new HttpError(401, 'Dieser PC wurde vom Team-Server abgemeldet.', { code: 'device_ended' })
  }
}

export function touchDevice(db, { id: userId, name }, device, now = new Date()) {
  if (!device) return
  const known = db.prepare('SELECT 1 FROM devices WHERE user_id = ? AND id = ?').get(userId, device.id)
  if (!known) audit(db, { id: userId, name }, 'user.signin', name, `${device.name || 'PC ohne Namen'} neu angemeldet`)
  db.prepare(`INSERT INTO devices (user_id, id, name, version, first_seen, last_seen) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
    ON CONFLICT (user_id, id) DO UPDATE SET name = excluded.name, version = excluded.version, last_seen = excluded.last_seen
      WHERE ended_at IS NULL AND (last_seen < ?6 OR name <> excluded.name OR version <> excluded.version)`)
    .run(userId, device.id, device.name, device.version, now.toISOString(), new Date(now - FRESH).toISOString())
}

export const listDevices = (db, userId, current) =>
  db.prepare(`SELECT ${COLUMNS} FROM devices d WHERE d.user_id = ? AND d.ended_at IS NULL ORDER BY d.last_seen DESC`).all(userId).map((d) => ({ ...d, current: d.id === current }))

export const allDevices = (db) =>
  db.prepare(`SELECT d.user_id AS userId, ${COLUMNS} FROM devices d WHERE d.ended_at IS NULL ORDER BY d.last_seen DESC`).all()

export function endDevice(db, actor, userId, id) {
  tx(db, () => {
    const d = db.prepare('SELECT d.name, u.name AS user FROM devices d JOIN users u ON u.id = d.user_id WHERE d.user_id = ? AND d.id = ? AND d.ended_at IS NULL').get(userId, id)
    if (!d) throw new HttpError(404, 'Dieses Gerät ist schon abgemeldet.')
    db.prepare("UPDATE devices SET ended_at = ?, name = '', version = '' WHERE user_id = ? AND id = ?").run(new Date().toISOString(), userId, id)
    audit(db, actor, 'user.device', d.user, `${d.name || 'PC ohne Namen'} abgemeldet`)
    poke('status') // offene Anfragen prüfen die Anmeldung gleich neu
  })
}
