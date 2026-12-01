// Gemeinsame Bausteine der Weboberfläche
import { useEffect, useId, useRef, useState } from 'react'
import { ArrowClockwise, Check, CheckCircle, Copy, WarningCircle } from '@phosphor-icons/react'
import Select from '../../src/Select.jsx'

export const ROLES = { admin: 'Administrator', member: 'Mitglied' }
export function size(bytes) {
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`
  const [by, unit] = bytes < 1024 ** 3 ? [1048576, 'MB'] : [1024 ** 3, 'GB']
  return `${(bytes / by).toLocaleString('de-DE', { maximumFractionDigits: 1 })} ${unit}`
}
export const dateTime = (iso) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })

const KINDS = {
  primary: 'bg-accent font-medium text-white hover:opacity-90 dark:text-bg',
  normal: 'border border-line bg-raised hover:bg-hover',
  danger: 'border border-danger text-danger hover:bg-hover',
}
const BUTTON = 'inline-flex min-h-9 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3 py-1.5 active:translate-y-px disabled:opacity-60'
export function Button({ kind = 'normal', busy = false, className = '', children, ...props }) {
  return (
    <button type="button" {...props} disabled={busy || props.disabled} aria-busy={busy || undefined} className={`${BUTTON} ${KINDS[kind]} ${className}`}>
      {children}
    </button>
  )
}
export const LinkButton = ({ kind = 'normal', className = '', children, ...props }) => <a {...props} className={`${BUTTON} ${KINDS[kind]} ${className}`}>{children}</a>

const CONTROL = 'w-full rounded-md border bg-raised px-3 py-1.5 min-h-9'

// Beschriftung über dem Feld, Hilfe und Fehler darunter. options: Auswahlliste statt Textfeld
export function Field({ label, help, error, options, className = '', ...props }) {
  const id = useId()
  const describe = [help && `${id}-h`, error && `${id}-e`].filter(Boolean).join(' ') || undefined
  const shared = { 'aria-describedby': describe, 'aria-invalid': error ? true : undefined }
  const border = error ? 'border-danger' : 'border-line'
  return (
    <div className={`grid content-start gap-1.5 ${className}`}>
      <label id={`${id}-l`} htmlFor={options ? undefined : id} className="font-medium">{label}</label>
      {options ? (
        <Select aria-labelledby={`${id}-l`} {...shared} {...props} className={`${CONTROL} ${border}`}>
          {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </Select>
      ) : (
        <input id={id} {...shared} {...props} className={`${CONTROL} ${border}`} />
      )}
      {help && <p id={`${id}-h`} className="text-muted">{help}</p>}
      {error && <p id={`${id}-e`} role="alert" className="text-danger">{error}</p>}
    </div>
  )
}

export function Note({ kind = 'info', children }) {
  const Icon = kind === 'ok' ? CheckCircle : WarningCircle
  return (
    <div role={kind === 'error' ? 'alert' : 'status'} className={`flex gap-2 rounded-md border px-3 py-2 ${kind === 'error' ? 'border-danger text-danger' : 'border-line bg-accent-soft text-text'}`}>
      <Icon size={18} className={`mt-px shrink-0 ${kind === 'error' ? '' : 'text-accent'}`} aria-hidden />
      <div className="min-w-0 break-words">{children}</div>
    </div>
  )
}

export function LoadError({ error, onRetry }) {
  return (
    <div className="grid justify-items-start gap-3">
      <Note kind="error">{error.message}</Note>
      <Button onClick={onRetry}><ArrowClockwise size={16} aria-hidden /> Noch einmal versuchen</Button>
    </div>
  )
}

// Platzhalter in der Form der späteren Zeilen
export function Loading({ rows = 4 }) {
  return (
    <div role="status" aria-label="Wird geladen">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex animate-pulse items-center gap-4 border-t border-line py-4 first:border-t-0">
          <div className="h-4 w-1/3 rounded-md bg-hover" />
          <div className="ml-auto h-4 w-24 rounded-md bg-hover" />
        </div>
      ))}
    </div>
  )
}

export function Page({ title, actions, children }) {
  useEffect(() => {
    document.title = `${title} - Nexora`
  }, [title])
  return (
    <main className="mx-auto w-full max-w-4xl px-4 py-6 md:px-10 md:py-10">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {actions}
      </div>
      {children}
    </main>
  )
}

// Natives <dialog>: Fokus bleibt innen, Esc schließt. Während etwas läuft, bleibt es offen
export function Dialog({ title, busy = false, onClose, children }) {
  const ref = useRef(null)
  const id = useId()
  useEffect(() => {
    ref.current.showModal()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby={id} onCancel={(e) => (e.preventDefault(), !busy && onClose())} className="w-[calc(100%-2rem)] max-w-lg rounded-lg border border-line bg-raised p-5 shadow-[var(--shadow)]">
      <h2 id={id} className="mb-4 text-lg font-semibold">{title}</h2>
      {children}
    </dialog>
  )
}

// Nennt die Folge und fragt nach; ein Fehler bleibt im Dialog stehen
export function Confirm({ title, text, action, danger = false, run, onClose }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function go() {
    setBusy(true)
    setError('')
    try {
      await run()
      onClose()
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }
  return (
    <Dialog title={title} busy={busy} onClose={onClose}>
      <div className="grid gap-4">
        <p>{text}</p>
        {error && <Note kind="error">{error}</Note>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button autoFocus disabled={busy} onClick={onClose}>Abbrechen</Button>
          <Button kind={danger ? 'danger' : 'primary'} busy={busy} onClick={go}>{action}</Button>
        </div>
      </div>
    </Dialog>
  )
}

export function CopyField({ label, value, help }) {
  const [state, setState] = useState('')
  const input = useRef(null)
  const id = useId()
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setState('ok')
      setTimeout(() => setState(''), 2500)
    } catch {
      input.current.select()
      setState('error')
    }
  }
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className="font-medium">{label}</label>
      <div className="flex gap-2">
        <input id={id} ref={input} readOnly value={value} onFocus={(e) => e.target.select()} className={`${CONTROL} min-w-0 border-line font-mono text-[13px]`} />
        <Button onClick={copy}>{state === 'ok' ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />} {state === 'ok' ? 'Kopiert' : 'Kopieren'}</Button>
      </div>
      {help && <p className="text-muted">{help}</p>}
      {state === 'error' && <p role="alert" className="text-danger">Kopieren ging nicht. Der Text ist markiert, drücke Strg+C.</p>}
    </div>
  )
}

// Lädt beim Anzeigen und auf Wunsch neu: [Daten, Fehler, neu laden, Daten setzen]
export function useLoad(load) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const fn = useRef(load)
  fn.current = load
  const reload = useRef(async () => {
    setError(null)
    try {
      setData(await fn.current())
    } catch (e) {
      setError(e)
    }
  }).current
  useEffect(() => {
    reload()
  }, [reload])
  return [data, error, reload, setData]
}
