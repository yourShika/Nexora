// Mehrere Punkte einer Liste zusammen ändern, ohne Oberfläche (die liegt in Bulk.jsx)
import { statusField } from './fields.js'
import { personsOf } from './people.js'

// Diese Felder lassen sich gemeinsam ändern, der Status zuerst. Nummer und Abhängigkeiten gehören zu einem einzelnen
// Punkt, mit Abhängigkeiten könnten sich die Punkte sonst gegenseitig blockieren
export const bulkFields = (fields) => {
  const status = statusField(fields)
  return [...(status ? [status] : []), ...fields.filter((f) => f !== status && !['nr', 'deps'].includes(f.type))]
}

// Mehrere Werte je Punkt: ergänzen, entfernen oder ersetzen
export const hasMany = (field) => ['multi', 'person'].includes(field.type)
export const MODES = { add: 'Ergänzen', remove: 'Entfernen', set: 'Ersetzen' }

// Neuer Wert eines Punkts. Namen gelten unabhängig von Groß und Klein als gleich
function combine(field, old, value, mode) {
  if (field.type === 'checkbox') return !!value
  if (mode === 'set' || !hasMany(field)) return value ?? null
  const [have, wanted] = [personsOf(old), personsOf(value)]
  const key = (v) => (field.type === 'person' ? v.trim().toLowerCase() : v)
  const known = new Set((mode === 'add' ? have : wanted).map(key))
  const next = mode === 'add' ? [...have, ...wanted.filter((v) => !known.has(key(v)))] : have.filter((v) => !known.has(key(v)))
  // Nichts geändert: den Wert so lassen, wie er gespeichert ist (ein Name auch ohne Liste)
  return next.length === have.length ? old : next.length ? next : null
}

const same = (a, b, field) => (field.type === 'checkbox' ? !a === !b : JSON.stringify(a ?? null) === JSON.stringify(b ?? null))

// Nur Punkte, bei denen sich wirklich etwas ändert: sonst entstehen leere Einträge im Verlauf und beim Abgleich
export const bulkChanges = (rows, field, value, mode = 'set') =>
  rows.map((r) => [r, combine(field, r.props?.[field.id], value, mode)])
    .filter(([r, next]) => !same(r.props?.[field.id], next, field))
    .map(([r, next]) => ({ id: r.id, fields: { props: { ...r.props, [field.id]: next ?? null } } }))

export const bulkLabel = (field, changes) => `${field.name} bei ${changes.length === 1 ? '1 Punkt' : `${changes.length} Punkten`} geändert`

// Kästchen angeklickt. order: sichtbare Punkte von oben nach unten; last: zuletzt angeklickt, range: mit Umschalt
export function pick(selected, order, id, { last, range } = {}) {
  const next = new Set(selected)
  const on = !next.has(id)
  const [a, b] = [order.indexOf(last), order.indexOf(id)]
  for (const x of range && a >= 0 && b >= 0 ? order.slice(Math.min(a, b), Math.max(a, b) + 1) : [id]) on ? next.add(x) : next.delete(x)
  return next
}

// Tasten für die Auswahl in einer Liste: 'clear' (Esc), 'all' (Strg+A) oder null. Nur, wenn nicht gerade
// etwas anderes die Taste braucht: Texteingabe, offenes Menü oder Fenster, oder ein anderer Teil der App hat den Fokus
const TYPING = 'input:not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=""], [contenteditable=true], [role=dialog], [role=menu], [role=listbox]'
export function markKey(e, { inside, count, any }) {
  if (e.defaultPrevented || e.altKey || e.target?.closest?.(TYPING) || !inside) return null
  if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.shiftKey) return any ? 'clear' : null
  if (e.key?.toLowerCase() === 'a' && (e.ctrlKey || e.metaKey) && !e.shiftKey) return count ? 'all' : null
  return null
}

// Windows-Meldungen durch Regeln beim gemeinsamen Ändern, je [Titel, Text]: eine wie immer, mehrere als eine
export const oneMessage = (list) =>
  list.length < 2 ? list[0] ?? null : ['Nexora', `${list.length} Meldungen durch Regeln. Einzelheiten stehen im Verlauf der Punkte.`]
