// Technische Fehler ins Protokoll dieses PCs schreiben (log.rs). Was davon übrig bleibt, steht in server/errorinfo.js
import { invoke } from '@tauri-apps/api/core'
import { save } from '@tauri-apps/plugin-dialog'
import { describe } from '../server/errorinfo.js'

const AGAIN = 10 * 60_000 // denselben Fehler höchstens so oft, z. B. wenn der Abgleich alle 30 s scheitert
const LIMIT = 100 // verschiedene Fehler in dieser Zeit
const seen = new Map()

// area: siehe AREAS in errorinfo.js. Darf selbst nie scheitern
export function note(area, error) {
  try {
    const entry = { area, ...describe(error) }
    const key = JSON.stringify(entry)
    const now = Date.now()
    for (const [k, at] of seen) if (now - at > AGAIN) seen.delete(k)
    if (seen.has(key) || seen.size >= LIMIT) return
    seen.set(key, now)
    invoke('log_write', { entry }).catch(() => {})
  } catch {}
}

// Protokoll als Datei speichern. Gibt den Text für die Rückmeldung zurück, leer bei Abbruch
export async function saveDiagnosis() {
  const target = await save({ title: 'Diagnose speichern', defaultPath: 'nexora-diagnose.json', filters: [{ name: 'JSON', extensions: ['json'] }] })
  if (!target) return ''
  const n = await invoke('log_export', { target })
  return n === 1 ? 'Ein Eintrag ist gespeichert.' : `${n} Einträge sind gespeichert.`
}

export function watchErrors() {
  addEventListener('error', (e) => {
    // Meldet der Browser bei jeder schnellen Größenänderung, ist kein Fehler
    if (/^ResizeObserver loop/.test(e.message)) return
    if (e.error) note('oberflaeche', e.error)
  })
  addEventListener('unhandledrejection', (e) => note('oberflaeche', e.reason))
}
