// Mehrere Punkte einer Liste zusammen ändern, ohne Oberfläche (die liegt in Bulk.jsx)
import { statusField } from './fields.js'

// Diese Felder lassen sich gemeinsam ändern
export const bulkFields = (fields) => [statusField(fields), fields.find((f) => f.id === 'person' && f.type === 'person'), fields.find((f) => f.id === 'due' && f.type === 'date')].filter(Boolean)

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// Nur Punkte, bei denen sich wirklich etwas ändert: sonst entstehen leere Einträge im Verlauf und beim Abgleich
export const bulkChanges = (rows, field, value) =>
  rows.filter((r) => !same(r.props?.[field.id], value)).map((r) => ({ id: r.id, fields: { props: { ...r.props, [field.id]: value ?? null } } }))

// Kästchen angeklickt. order: sichtbare Punkte von oben nach unten; last: zuletzt angeklickt, range: mit Umschalt
export function pick(selected, order, id, { last, range } = {}) {
  const next = new Set(selected)
  const on = !next.has(id)
  const [a, b] = [order.indexOf(last), order.indexOf(id)]
  for (const x of range && a >= 0 && b >= 0 ? order.slice(Math.min(a, b), Math.max(a, b) + 1) : [id]) on ? next.add(x) : next.delete(x)
  return next
}

// Nächste freie Nummer, solange der neue Stand der Liste noch nicht da ist. taken: Liste → nächste Nummer
export function takeNumber(taken, listId, nextNr) {
  const nr = Math.max(nextNr, taken.get(listId) ?? 0)
  taken.set(listId, nr + 1)
  return nr
}

// Windows-Meldungen durch Regeln beim gemeinsamen Ändern, je [Titel, Text]: eine wie immer, mehrere als eine
export const oneMessage = (list) =>
  list.length < 2 ? list[0] ?? null : ['Nexora', `${list.length} Meldungen durch Regeln. Einzelheiten stehen im Verlauf der Punkte.`]
