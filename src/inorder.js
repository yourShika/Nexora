// Aufgaben mit demselben Schlüssel nacheinander, verschiedene gleichzeitig. Scheitert eine, laufen die nächsten trotzdem.
// Nötig, weil die Datenbank mehrere Verbindungen nutzt: sonst kann eine ältere Änderung nach einer neueren ankommen
export function createInOrder() {
  const last = new Map()
  const run = (key, task) => {
    run.started++
    const next = (last.get(key) ?? Promise.resolve()).then(task, task)
    last.set(key, next)
    const clean = () => last.get(key) === next && last.delete(key)
    next.then(clean, clean)
    return next
  }
  run.started = 0
  run.idle = () => Promise.allSettled([...last.values()])
  return run
}

// Lesen, ohne eigene Änderungen zu übersehen, die gerade noch gespeichert werden: sonst springt die Anzeige zurück.
// shortcut: wird ununterbrochen gespeichert, gilt nach tries Versuchen der letzte Stand; der nächste Abruf holt den Rest
export async function readSettled(run, read, tries = 5) {
  for (let i = 1; ; i++) {
    const { started } = run
    await run.idle()
    const result = await read()
    if (run.started === started || i >= tries) return result
  }
}
