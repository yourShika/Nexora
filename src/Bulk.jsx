// Leiste über Tabelle, Liste und Kanban, sobald Punkte ausgewählt sind. Bleibt beim Scrollen oben stehen: ein Feld für alle ändern oder alle in den Papierkorb
import { useState } from 'react'
import { Trash, X } from '@phosphor-icons/react'
import { bulkChanges, bulkFields, bulkLabel, hasMany, MODES } from './bulk.js'
import { typedValue } from './fields.js'
import { FieldEditor } from './Props.jsx'
import Select from './Select.jsx'

const TYPED = ['text', 'number', 'link']
const points = (n) => (n === 1 ? '1 Punkt' : `${n} Punkte`)

export default function BulkBar({ db, rows, fields, onMany, onClear, addOption }) {
  const choice = bulkFields(fields)
  const [id, setId] = useState(choice[0]?.id)
  const [value, setValue] = useState(null)
  const [text, setText] = useState('')
  const [mode, setMode] = useState('add')
  const [busy, setBusy] = useState(false)
  const field = choice.find((f) => f.id === id) ?? choice[0]
  // Getipptes gilt sofort und nicht erst beim Verlassen des Felds: sonst stünde am Knopf noch „leeren“
  const typed = field && TYPED.includes(field.type)
  const next = typed ? typedValue(field, text) : value
  const invalid = typed && next === undefined
  const many = field && hasMany(field)
  const empty = field?.type !== 'checkbox' && (next == null || (Array.isArray(next) && !next.length))
  const clears = empty && !invalid && field?.type !== 'status' && (!many || mode === 'set')
  const changes = field && !invalid ? bulkChanges(rows, field, empty ? null : next, many ? mode : 'set') : []
  const choose = (next) => (setId(next), setValue(null), setText(''), setMode('add'))

  async function run(list, label) {
    setBusy(true)
    const done = await onMany(list, label)
    setBusy(false)
    return done
  }

  return (
    <div role="toolbar" aria-label="Ausgewählte Punkte ändern" className="sticky top-0 z-20 mb-2 flex shadow-sm flex-wrap items-center gap-2 rounded-md border border-line bg-accent-soft px-3 py-1.5 text-sm">
      <span role="status" className="font-medium">{points(rows.length)} ausgewählt</span>
      {field && (
        <>
          <Select value={field.id} onChange={(e) => choose(e.target.value)} aria-label="Feld" className="rounded-md border border-line bg-raised px-2 py-1">
            {choice.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select>
          {many && (
            <Select value={mode} onChange={(e) => setMode(e.target.value)} aria-label="Werte ergänzen, entfernen oder ersetzen" className="rounded-md border border-line bg-raised px-2 py-1">
              {Object.entries(MODES).map(([m, label]) => <option key={m} value={m}>{label}</option>)}
            </Select>
          )}
          {typed ? (
            <input
              value={text}
              aria-label={field.name}
              aria-invalid={invalid}
              title={invalid ? 'Keine gültige Zahl' : undefined}
              inputMode={field.type === 'number' ? 'decimal' : undefined}
              placeholder="Neuer Wert"
              onChange={(e) => setText(e.target.value)}
              className={`w-40 rounded-md border bg-raised px-2 py-1 outline-none placeholder:text-faint focus:border-accent ${invalid ? 'border-danger' : 'border-line'}`}
            />
          ) : (
            <span className="min-w-32 rounded-md border border-line bg-raised">
              <FieldEditor key={field.id} field={field} value={value} db={db} onChange={setValue} onAddOption={mode === 'remove' ? undefined : (name) => addOption(field.id, name)} />
            </span>
          )}
          {invalid && <span className="text-danger">Keine gültige Zahl</span>}
          <button
            // Ein Punkt ohne Status wäre in Kanban und bei „Erledigte ausblenden“ nicht richtig einzuordnen
            disabled={busy || !changes.length || (empty && !clears)}
            onClick={() => run(changes, bulkLabel(field, changes))}
            className="rounded-md bg-accent px-3 py-1 font-medium text-white disabled:opacity-50 dark:text-bg"
          >
            {busy ? 'Wird geändert …' : clears ? `${field.name} leeren` : 'Übernehmen'}
          </button>
        </>
      )}
      <span className="flex-1" />
      <button
        disabled={busy}
        onClick={() => run(rows.map((r) => ({ id: r.id, fields: { deleted_at: new Date().toISOString() } })), `${points(rows.length)} in den Papierkorb gelegt`)}
        className="flex items-center gap-1.5 rounded-md px-2 py-1 text-muted hover:bg-hover hover:text-danger disabled:opacity-50"
      >
        <Trash size={15} /> In den Papierkorb
      </button>
      <button aria-label="Auswahl aufheben" title="Auswahl aufheben" onClick={onClear} className="rounded p-1 text-muted hover:bg-hover hover:text-text"><X size={15} /></button>
    </div>
  )
}
