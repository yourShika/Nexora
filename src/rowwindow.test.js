import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rowWindow } from './rowwindow.js'

test('Große Tabelle: nur sichtbare Zeilen mit Puffer, Platzhalter ergeben zusammen die ganze Höhe', () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `r${i}`)
  const heights = new Map(ids.map((id, i) => [id, i % 10 ? 40 : 60])) // jede zehnte Zeile mit Kommentar
  const total = 100 * 60 + 900 * 40
  const check = (viewTop, viewBottom) => {
    const w = rowWindow(ids, heights, viewTop, viewBottom, { extra: 200 })
    const shown = ids.slice(w.from, w.to).reduce((s, id) => s + heights.get(id), 0)
    assert.equal(w.top + shown + w.bottom, total)
    // Alles zwischen viewTop und viewBottom ist gezeichnet
    assert.ok(w.top <= Math.max(0, viewTop - 200) + 60 && w.top <= viewTop)
    assert.ok(total - w.bottom >= Math.min(total, viewBottom))
    return w
  }
  assert.deepEqual(check(0, 800).from, 0)
  const mid = check(20000, 20800)
  assert.ok(mid.to - mid.from < 40, `${mid.to - mid.from} Zeilen`)
  assert.equal(check(total - 500, total).to, 1000)
  // Noch nicht gemessene Zeilen zählen mit der geschätzten Höhe
  const w = rowWindow(ids, new Map(), 3700, 4500, { est: 37, extra: 0 })
  assert.deepEqual([w.from, w.top, w.to], [99, 3663, 122]) // eine Zeile, die genau an der Kante endet, wird mitgezeichnet
  assert.deepEqual(rowWindow([], new Map(), 0, 500), { from: 0, to: 0, top: 0, bottom: 0 })
})
