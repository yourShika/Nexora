// Aufgaben mit demselben Schlüssel nacheinander, verschiedene gleichzeitig. Scheitert eine, laufen die nächsten trotzdem.
// Nötig, weil die Datenbank mehrere Verbindungen nutzt: sonst kann eine ältere Änderung nach einer neueren ankommen
export function createInOrder() {
  const last = new Map()
  return (key, task) => {
    const next = (last.get(key) ?? Promise.resolve()).then(task, task)
    last.set(key, next)
    const clean = () => last.get(key) === next && last.delete(key)
    next.then(clean, clean)
    return next
  }
}
