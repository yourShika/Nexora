// Suchen auf der Seite, ohne Oberfläche (die liegt in FindBar.jsx)
export const MAX_HITS = 1000

// parts: Textstücke der Reihe nach, { text, block }. Stücke desselben Blocks gehören zusammen: so wird auch gefunden,
// was mitten im Wort fett ist. Über Absätze hinweg wird nicht gesucht.
// Gibt Treffer als { from: [Stück, Stelle], to: [Stück, Stelle] } zurück, höchstens MAX_HITS
export function findHits(parts, query) {
  if (!query.trim()) return []
  // Groß- und Kleinschreibung egal. Als Muster statt mit toLowerCase(), weil das bei manchen Zeichen die Länge ändert
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'giu')
  const hits = []
  for (let i = 0; i < parts.length; ) {
    let end = i
    let text = ''
    const starts = []
    for (; end < parts.length && parts[end].block === parts[i].block; end++) {
      starts.push(text.length)
      text += parts[end].text
    }
    // last: das Ende gehört noch zum Stück davor, nicht zum Anfang des nächsten
    const at = (pos, last) => {
      let k = starts.length - 1
      while (k > 0 && (last ? starts[k] >= pos : starts[k] > pos)) k--
      return [i + k, pos - starts[k]]
    }
    for (const m of text.matchAll(pattern)) {
      hits.push({ from: at(m.index, false), to: at(m.index + m[0].length, true) })
      if (hits.length === MAX_HITS) return hits
    }
    i = end
  }
  return hits
}
