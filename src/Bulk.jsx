// Leiste über der Tabelle, sobald Punkte ausgewählt sind: ein Feld für alle ändern oder alle in den Papierkorb
import { useState } from 'react'
import { Trash, X } from '@phosphor-icons/react'
import { bulkChanges, bulkFields } from './bulk.js'
import { FieldEditor } from './Props.jsx'
import Select from './Select.jsx'

const points = (n) => (n === 1 ? '1 Punkt' : `${n} Punkte`)

export default function BulkBar({ db, rows, fields, onMany, onClear, addOption }) {
  const choice = bulkFields(fields)
  const [id, setId] = useState(choice[0]?.id)
  const [value, setValue] = useState(null)
  const [busy, setBusy] = useState(false)
  const field = choice.find((f) => f.id === id) ?? choice[0]
  const empty = value == null || (Array.isArray(value) && !value.length)
  const changes = field ? bulkChanges(rows, field, empty ? null : value) : []

  async function run(list, label) {
    setBusy(true)
    const done = await onMany(list, label)
    setBusy(false)
    return done
  }

  return (
    <div role="toolbar" aria-label="Ausgewählte Punkte ändern" className="sticky left-0 mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-accent-soft px-3 py-1.5 text-sm">
      <span role="status" className="font-medium">{points(rows.length)} ausgewählt</span>
      {field && (
        <>
          <Select value={field.id} onChange={(e) => (setId(e.target.value), setValue(null))} aria-label="Feld" className="rounded-md border border-line bg-raised px-2 py-1">
            {choice.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select>
          <span className="min-w-32 rounded-md border border-line bg-raised">
            <FieldEditor key={field.id} field={field} value={value} db={db} onChange={setValue} onAddOption={(name) => addOption(field.id, name)} />
          </span>
          <button
            // Ein Punkt ohne Status wäre in Kanban und bei „Erledigte ausblenden“ nicht richtig einzuordnen
            disabled={busy || !changes.length || (empty && field.type === 'status')}
            onClick={() => run(changes, `${field.name} bei ${changes.length === 1 ? '1 Punkt' : `${changes.length} Punkten`} geändert`)}
            className="rounded-md bg-accent px-3 py-1 font-medium text-white disabled:opacity-50 dark:text-bg"
          >
            {busy ? 'Wird geändert …' : empty && field.type !== 'status' ? `${field.name} leeren` : 'Übernehmen'}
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
