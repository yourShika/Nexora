// Große Tabellen: nur die Zeilen zeichnen, die gerade zu sehen sind, dazu einen Puffer. Ohne Oberfläche, damit es testbar ist.
// heights: gemessene Höhen je Zeile, fehlende zählen als est. Gibt { from, to, top, bottom } zurück: Zeilen from bis to - 1,
// darüber und darunter Platzhalter in dieser Höhe, damit Scrollbalken und Lage stimmen
export function rowWindow(ids, heights, viewTop, viewBottom, { est = 37, extra = 600 } = {}) {
  let from = 0
  let to = ids.length
  let top = 0
  let acc = 0
  for (let i = 0; i < ids.length; i++) {
    const h = heights.get(ids[i]) ?? est
    if (acc + h < viewTop - extra) (from = i + 1), (top = acc + h)
    else if (acc > viewBottom + extra) {
      to = i
      break
    }
    acc += h
  }
  let bottom = 0
  for (let i = to; i < ids.length; i++) bottom += heights.get(ids[i]) ?? est
  return { from, to, top, bottom }
}
