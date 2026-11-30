// Offene Anfragen (Long-Poll): Wer auf eine Änderung wartet, bekommt sofort Antwort, spätestens nach 25 s.
// Das bleibt unter den üblichen 60 s der Reverse-Proxys und braucht kein WebSocket
export const WAIT = 25_000

const waiting = new Map() // Schlüssel → Set(Wecker)

// Erst nach dem laufenden Schritt wecken, dann ist die Datenbank-Transaktion abgeschlossen
export function poke(key) {
  setImmediate(() => {
    for (const wake of [...(waiting.get(key) ?? [])]) wake()
  })
}

// Kehrt zurück, wenn sich etwas geändert hat, die Zeit um ist oder die App die Verbindung getrennt hat
export function waitFor(key, ms, res) {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer)
      res?.off('close', wake)
      const set = waiting.get(key)
      set?.delete(wake)
      if (!set?.size) waiting.delete(key)
      resolve()
    }
    const timer = setTimeout(wake, ms)
    if (!waiting.has(key)) waiting.set(key, new Set())
    waiting.get(key).add(wake)
    res?.on('close', wake)
  })
}

// Beim Beenden: alle Wartenden antworten lassen
export function stopWaiting() {
  for (const set of [...waiting.values()]) for (const wake of [...set]) wake()
}

// Fragt ready() nach jedem Wecken erneut, bis es etwas liefert. check() prüft dabei Konto und Recht neu:
// wer inzwischen gesperrt ist, bekommt nichts mehr
export async function until(key, { wait, res, check, ready }) {
  const end = Date.now() + Math.min(Math.max(Number(wait) || 0, 0), WAIT)
  for (;;) {
    const left = end - Date.now()
    const result = ready(left <= 0)
    if (result !== undefined) return result
    await waitFor(key, left, res)
    if (res?.destroyed) return {} // niemand wartet mehr auf die Antwort
    await check()
  }
}
