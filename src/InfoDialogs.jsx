// Kleine Fenster nur zum Lesen: Tastenkürzel (F1) und die letzten Meldungen
import { useEffect, useRef } from 'react'
import { X } from '@phosphor-icons/react'
import { HOTKEYS, hotkeyLabel } from './hotkey.js'
import { SHORTCUTS } from './shortcuts.js'

function InfoDialog({ title, onClose, children }) {
  const ref = useRef(null)
  useEffect(() => {
    const back = document.activeElement
    ref.current.focus()
    return () => back?.isConnected && back.focus({ preventScroll: true })
  }, [])
  return (
    <div
      role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), onClose())
        // Nur ein Knopf: Tab bleibt im Fenster
        if (e.key === 'Tab' && !e.ctrlKey) (e.preventDefault(), ref.current.focus())
      }}
      className="anim-fade fixed inset-0 z-50 grid place-items-center bg-[rgb(10_20_22/0.35)] p-6"
    >
      <div className="anim-pop flex max-h-[80vh] w-full max-w-xl flex-col rounded-xl border border-line bg-raised shadow-[var(--shadow)]">
        <div className="flex items-center gap-3 border-b border-line px-5 py-4">
          <h2 className="flex-1 text-lg font-semibold">{title}</h2>
          <button ref={ref} aria-label="Schließen" onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-text"><X size={16} /></button>
        </div>
        <div className="overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  )
}

// Auch in den Einstellungen unter „Tastenkürzel“
export function ShortcutList() {
  return SHORTCUTS.map(([group, list]) => <Group key={group} title={group} list={list} />)
}

const Group = ({ title, list }) => (
  <section className="mb-5 last:mb-0">
    <h3 className="mb-1 font-medium">{title}</h3>
    <dl className="divide-y divide-line text-sm">
      {list.map(([keys, text]) => (
        <div key={keys} className="grid gap-x-4 py-1.5 sm:grid-cols-[14rem_1fr]">
          <dt className="font-medium">{keys}</dt>
          <dd className="text-muted">{text}</dd>
        </div>
      ))}
    </dl>
  </section>
)

export function ShortcutsDialog({ hotkeys, onClose }) {
  return (
    <InfoDialog title="Tastenkürzel" onClose={onClose}>
      <Group title="Überall in Windows, solange Nexora läuft" list={HOTKEYS.map((h) => [hotkeyLabel(hotkeys[h.id]), h.label])} />
      <ShortcutList />
      <p className="mt-5 text-sm text-muted">Die Kürzel für Windows änderst du unter Einstellungen, Tastenkürzel.</p>
    </InfoDialog>
  )
}

// list: neueste zuerst, { at, text, error }
export function NoticesDialog({ list, onClose }) {
  return (
    <InfoDialog title="Letzte Meldungen" onClose={onClose}>
      {list.length === 0 ? <p className="text-muted">Seit dem Start gab es noch keine Meldungen.</p> : (
        <ul className="divide-y divide-line text-sm">
          {list.map((n, i) => (
            <li key={i} className="grid grid-cols-[4.5rem_1fr] gap-3 py-2">
              <time dateTime={new Date(n.at).toISOString()} className="tabular-nums text-muted">{new Date(n.at).toLocaleTimeString('de-DE')}</time>
              <span className={`min-w-0 break-words ${n.error ? 'text-danger' : ''}`}>{n.error && <span className="sr-only">Fehler: </span>}{n.text}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-sm text-muted">Nur bis zum Beenden von Nexora und nur aus diesem Fenster, höchstens die letzten 50.</p>
    </InfoDialog>
  )
}
