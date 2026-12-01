// Fehler aus dem Protokoll dieses PCs an den Team-Server schicken, wenn ein Admin das eingeschaltet hat.
// Ohne Tauri, damit die Tests es mit dem echten Server prüfen können
import { checked } from '../server/errorinfo.js'

const SENT = 'fehler-gesendet' // bis zu diesem Zeitpunkt erledigt: gesendet oder verworfen
const PART = 50

// read() → Einträge des Protokolls; get/set: Einstellungen dieses PCs.
// shortcut: geht nur die Antwort verloren, zählt derselbe Fehler auf dem Server doppelt
export async function sendErrors({ read, api, get, set }) {
  const done = Number(await get(SENT)) || 0
  const fresh = (await read()).filter((e) => e.at > done).sort((a, b) => a.at - b.at)
  if (!fresh.length) return 0
  // Immer erst fragen. Ohne Antwort bleibt alles hier und wird später entschieden
  const { enabled, since } = await api('GET', '/api/errors')
  const start = Date.parse(since)
  const list = enabled && start ? fresh.filter((e) => e.at >= start) : []
  let sent = 0
  for (let i = 0; i < list.length; i += PART) {
    const part = list.slice(i, i + PART)
    const errors = part.map(checked).filter(Boolean)
    // Gerade ausgeschaltet: der Rest wird auch nicht mehr gesendet
    if (errors.length && !(await api('POST', '/api/errors', { errors })).enabled) break
    sent += errors.length
    await set(SENT, String(part.at(-1).at))
  }
  await set(SENT, String(fresh.at(-1).at))
  return sent
}
