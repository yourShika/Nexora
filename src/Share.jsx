import { useEffect, useId, useState } from 'react'
import { ArrowsClockwise, X } from '@phosphor-icons/react'
import { useApp } from './ctx.js'
import Shares, { Ask, LEVELS } from './Shares.jsx'
import { PROBLEMS, team, teamText } from './team.js'

// Notizbuch teilen, Stand des Abgleichs sehen und Rechte vergeben (Rechtsklick auf das Notizbuch)
export default function ShareDialog({ node, onClose }) {
  const app = useApp()
  const { books, error: offline, problems, sync } = app.team
  const book = books.get(node.id)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [ask, setAsk] = useState(false)
  const id = useId()
  const title = node.title || 'Ohne Titel'
  useEffect(() => {
    const esc = (e) => e.key === 'Escape' && !e.defaultPrevented && !busy && onClose()
    addEventListener('keydown', esc)
    return () => removeEventListener('keydown', esc)
  }, [busy, onClose])

  async function run(fn) {
    setBusy(true)
    setError('')
    try {
      await fn()
      await sync()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  // Erst die neuesten Änderungen der anderen holen: beim Inhaber bleibt die einzige Kopie
  const end = async () => {
    const failed = await sync()
    if (failed) throw new Error(failed)
    await team.end(node.id)
    await sync()
  }
  const mine = problems.filter((p) => p.id === node.id)

  return (
    <div
      role="dialog" aria-modal="true" aria-labelledby={id}
      onClick={(e) => e.target === e.currentTarget && !busy && onClose()}
      className="anim-fade fixed inset-0 z-40 flex justify-center overflow-y-auto bg-[rgb(10_20_22/0.4)] px-4 py-[8vh]"
    >
      <div className="anim-pop h-fit w-[36rem] max-w-full rounded-xl border border-line bg-raised p-5 shadow-[var(--shadow)]">
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 id={id} className="min-w-0 break-words font-semibold">{book ? `Team-Notizbuch „${title}“` : `„${title}“ teilen`}</h2>
          <button aria-label="Schließen" disabled={busy} onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-text"><X size={16} /></button>
        </div>

        {book ? (
          <div className="grid gap-5">
            <div className="flex flex-wrap items-center gap-3 rounded-md bg-hover px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 basis-64" aria-live="polite">
                {book.is_owner ? 'Du bist Inhaber.' : `Inhaber ist ${book.owner || 'unbekannt'}. Dein Recht: ${LEVELS[book.level]}.`} {teamText(book, offline)}
              </span>
              <button disabled={busy} onClick={() => run(async () => {})} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-accent hover:bg-bg disabled:opacity-60">
                <ArrowsClockwise size={14} className={busy ? 'animate-spin' : ''} /> Jetzt abgleichen
              </button>
            </div>
            {mine.length > 0 && (
              <ul role="alert" className="grid gap-1 text-sm text-danger">
                {mine.map((p, i) => <li key={i}>{p.title || 'Ohne Titel'}: {p.message}</li>)}
              </ul>
            )}
            {book.problem && book.problem in PROBLEMS && book.problem !== 'trashed' ? (
              !!book.is_owner && (ask ? (
                <Ask
                  text="Das Notizbuch gehört danach nur noch dir und wird nicht mehr abgeglichen. Auf dem Team-Server ändert sich nichts."
                  action="Wieder privat machen" danger={false} busy={busy} onNo={() => setAsk(false)} onYes={() => run(() => team.release(node.id)).then(() => setAsk(false))}
                />
              ) : (
                <button onClick={() => setAsk(true)} className="justify-self-start rounded-md border border-line px-3 py-1.5 hover:bg-hover">Wieder privat machen …</button>
              ))
            ) : book.level === 'manage' && !offline ? (
              <Shares id={node.id} api={team.api} onEnd={end} onChange={sync} />
            ) : offline ? (
              <p className="text-muted">Rechte lassen sich nur mit Verbindung zum Team-Server ändern.</p>
            ) : (
              <p className="text-muted">Rechte vergeben kann, wer das Notizbuch verwalten darf.</p>
            )}
          </div>
        ) : (
          <div className="grid gap-4">
            <p className="text-muted">
              Alles in diesem Notizbuch kommt auf den Team-Server: Seiten, Listen, Kommentare, Bilder und Anhänge, auch was darin im Papierkorb liegt.
              Frühere Fassungen bleiben auf diesem PC. Du kannst weiter ohne Verbindung arbeiten, Nexora gleicht danach ab.
            </p>
            <p className="text-muted">
              Zuerst hast nur du Zugriff. Danach vergibst du Rechte an Personen oder Gruppen. Server-Administratoren sehen Name, Inhaber und Rechte, aber ohne eigenes Recht keinen Inhalt.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button disabled={busy} onClick={onClose} className="rounded-md px-3 py-1.5 text-muted hover:bg-hover">Abbrechen</button>
              <button autoFocus disabled={busy} onClick={() => run(() => team.share(node.id))} className="rounded-md bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-60 dark:text-bg">
                {busy ? 'Wird übertragen' : 'Teilen'}
              </button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="mt-4 text-danger">
            {error}
            {/^(Nicht angemeldet|Dieser PC wurde vom Team-Server abgemeldet)$/.test(error) && (
              <>
                {'. '}
                <button onClick={() => (onClose(), app.openTeamSettings())} className="underline">Am Team-Server anmelden</button>
              </>
            )}
          </p>
        )}
      </div>
    </div>
  )
}
