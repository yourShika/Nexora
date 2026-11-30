// Rechte eines Team-Notizbuchs. Dieselbe Ansicht in der Desktop-App (Share.jsx) und im Browser (server/web/Notebooks.jsx),
// darum ohne Tauri. api(Methode, Pfad, Daten) kommt vom Aufrufer; der Server prüft jedes Recht noch einmal
import { useEffect, useId, useRef, useState } from 'react'
import { Trash, User, UsersThree } from '@phosphor-icons/react'
import Select from './Select.jsx'

export const LEVELS = { read: 'Lesen', edit: 'Bearbeiten', manage: 'Verwalten' }

const BUTTON = 'inline-flex min-h-9 items-center justify-center gap-2 whitespace-nowrap rounded-md px-3 py-1.5 active:translate-y-px disabled:opacity-60'
const NORMAL = `${BUTTON} border border-line bg-raised hover:bg-hover`
const PRIMARY = `${BUTTON} bg-accent font-medium text-white hover:opacity-90 dark:text-bg`
const DANGER = `${BUTTON} border border-danger text-danger hover:bg-hover`
const SELECT = 'min-h-9 w-full rounded-md border border-line bg-raised px-3 py-1.5'

// Nennt die Folge und fragt an Ort und Stelle nach
export function Ask({ text, action, danger = true, busy, onYes, onNo }) {
  return (
    <div role="alertdialog" aria-label={action} className="grid gap-3 rounded-md border border-line bg-hover p-3">
      <p>{text}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" autoFocus disabled={busy} onClick={onNo} className={NORMAL}>Abbrechen</button>
        <button type="button" disabled={busy} onClick={onYes} className={danger ? DANGER : PRIMARY}>{action}</button>
      </div>
    </div>
  )
}

function Labeled({ label, className = '', children }) {
  const id = useId()
  return (
    <div className={`grid content-start gap-1.5 ${className}`}>
      <span id={id} className="font-medium">{label}</span>
      {children(id)}
    </div>
  )
}

// onEnd: Teilen beenden, nur für den Inhaber und nur in der App, weil sie vorher abgleicht. onChange nach jeder Änderung, damit der Aufrufer seine Liste neu lädt
export default function Shares({ id, api, onEnd, onChange }) {
  const [data, setData] = useState(null) // { nb, people }
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState(null)
  const [who, setWho] = useState('')
  const [level, setLevel] = useState('read')
  const [owner, setOwner] = useState('')
  const path = `/api/notebooks/${encodeURIComponent(id)}`
  const alive = useRef(true)

  async function load() {
    setError('')
    try {
      const [nb, people] = await Promise.all([api('GET', `${path}/shares`), api('GET', '/api/people')])
      if (alive.current) setData({ nb, people })
    } catch (e) {
      if (alive.current) setError(e.message)
    }
  }
  useEffect(() => {
    alive.current = true
    load()
    return () => {
      alive.current = false
    }
  }, [id])

  // Nur eine Änderung gleichzeitig; nach einem Fehler gilt wieder, was der Server kennt
  async function run(fn) {
    setBusy(true)
    setError('')
    try {
      await fn()
      setAsk(null)
      onChange?.()
    } catch (e) {
      setAsk(null)
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  const share = (s, to) => run(async () => {
    const nb = await api('PUT', `${path}/shares`, { kind: s.kind, subject: s.subject, level: to })
    setData((d) => ({ ...d, nb }))
  })

  if (!data) {
    return error ? (
      <div className="grid justify-items-start gap-3">
        <p role="alert" className="text-danger">{error}</p>
        <button type="button" onClick={load} className={NORMAL}>Noch einmal versuchen</button>
      </div>
    ) : (
      <div role="status" aria-label="Wird geladen" className="grid animate-pulse gap-3">
        <div className="h-5 w-1/2 rounded-md bg-hover" />
        <div className="h-5 w-2/3 rounded-md bg-hover" />
      </div>
    )
  }
  const { nb, people } = data
  if (!nb.shares) return <p>Du darfst die Rechte dieses Notizbuchs nicht mehr verwalten.</p>

  const has = (kind, subject) => nb.shares.some((s) => s.kind === kind && s.subject === subject)
  const users = people.users.filter((u) => u.id !== nb.owner.id)
  const free = [
    ...users.filter((u) => !has('user', u.id)).map((u) => ({ key: `user:${u.id}`, label: u.email ? `${u.name} (${u.email})` : u.name })),
    ...people.groups.filter((g) => !has('group', g)).map((g) => ({ key: `group:${g}`, label: `Gruppe ${g}` })),
  ]
  const ownerTo = users.find((u) => u.id === owner)

  return (
    <div className="grid gap-5">
      {error && <p role="alert" className="text-danger">{error}</p>}

      <ul aria-label="Wer Zugriff hat">
        <li className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
          <User size={18} className="shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{nb.owner.name}</span>
          <span className="text-muted">Inhaber</span>
        </li>
        {nb.shares.map((s) => {
          const key = `${s.kind}:${s.subject}`
          const Icon = s.kind === 'group' ? UsersThree : User
          return (
            <li key={key} className="grid gap-2 border-t border-line py-1.5">
              <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
                <Icon size={18} className="shrink-0 text-muted" aria-hidden />
                <span className="min-w-0 flex-1 basis-40 break-words">
                  {s.kind === 'group' ? `Gruppe ${s.name}` : s.name}
                  {s.status && s.status !== 'active' && <span className="text-muted"> (gesperrt)</span>}
                </span>
                <Select aria-label={`Recht für ${s.name}`} disabled={busy} value={s.level} onChange={(e) => share(s, e.target.value)} className={`${SELECT} !w-36`}>
                  {Object.entries(LEVELS).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
                </Select>
                <button type="button" aria-label={`${s.name} entfernen`} title="Entfernen" disabled={busy} onClick={() => setAsk(key)} className="grid size-9 place-items-center rounded-md text-muted hover:bg-hover hover:text-danger disabled:opacity-60">
                  <Trash size={16} aria-hidden />
                </button>
              </div>
              {ask === key && (
                <Ask
                  text={`${s.kind === 'group' ? `Die Gruppe ${s.name}` : s.name} verliert dieses Recht. Wer danach keinen Zugriff mehr hat, verliert beim nächsten Kontakt auch die Kopie auf dem PC. Eigene Änderungen, die noch nicht übertragen sind, bleiben dort als privates Notizbuch.`}
                  action="Recht entziehen" busy={busy} onYes={() => share(s, null)} onNo={() => setAsk(null)}
                />
              )}
            </li>
          )
        })}
      </ul>

      <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto]">
        <Labeled label="Person oder Gruppe">
          {(l) => (
            <Select aria-labelledby={l} disabled={busy || !free.length} value={who} onChange={(e) => setWho(e.target.value)} className={SELECT}>
              <option value="">{free.length ? 'Auswählen' : 'Alle haben schon Zugriff'}</option>
              {free.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </Select>
          )}
        </Labeled>
        <Labeled label="Recht">
          {(l) => (
            <Select aria-labelledby={l} disabled={busy} value={level} onChange={(e) => setLevel(e.target.value)} className={SELECT}>
              {Object.entries(LEVELS).map(([v, text]) => <option key={v} value={v}>{text}</option>)}
            </Select>
          )}
        </Labeled>
        <button
          type="button" disabled={busy || !who} className={PRIMARY}
          onClick={() => share({ kind: who.slice(0, who.indexOf(':')), subject: who.slice(who.indexOf(':') + 1) }, level).then(() => setWho(''))}
        >
          Freigeben
        </button>
      </div>
      <p className="text-muted">
        Zur Auswahl stehen Personen mit aktivem Konto und deine eigenen Entra-Gruppen. Wer verwalten darf, kann auch Rechte vergeben und fremde Kommentare löschen.
      </p>

      {nb.isOwner && (
        <div className="grid gap-3 border-t border-line pt-4">
          <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Labeled label="Neuer Inhaber">
              {(l) => (
                <Select aria-labelledby={l} disabled={busy || !users.length} value={owner} onChange={(e) => (setOwner(e.target.value), setAsk(null))} className={SELECT}>
                  <option value="">{users.length ? 'Auswählen' : 'Es gibt noch keine weiteren Konten'}</option>
                  {users.map((u) => <option key={u.id} value={u.id}>{u.email ? `${u.name} (${u.email})` : u.name}</option>)}
                </Select>
              )}
            </Labeled>
            <button type="button" disabled={busy || !ownerTo} onClick={() => setAsk('owner')} className={NORMAL}>Übertragen</button>
          </div>
          {ask === 'owner' && ownerTo && (
            <Ask
              text={`${ownerTo.name} wird Inhaber und kann das Teilen beenden. Du behältst das Recht „Verwalten“.`}
              action="Inhaber übertragen" danger={false} busy={busy} onNo={() => setAsk(null)}
              onYes={() => run(async () => {
                await api('PUT', `${path}/owner`, { user: ownerTo.id })
                setOwner('')
                await load()
              })}
            />
          )}
          {!onEnd ? (
            <p className="text-muted">Das Teilen beendest du in der Desktop-App, weil sie vorher noch einmal abgleicht.</p>
          ) : ask === 'end' ? (
            <Ask
              text="Nexora gleicht noch einmal ab. Danach verlieren alle anderen das Notizbuch beim nächsten Kontakt, bei dir bleibt es als privates Notizbuch."
              action="Teilen beenden" busy={busy} onNo={() => setAsk(null)} onYes={() => run(onEnd)}
            />
          ) : (
            <button type="button" disabled={busy} onClick={() => setAsk('end')} className={`${DANGER} justify-self-start`}>Teilen beenden</button>
          )}
        </div>
      )}
    </div>
  )
}
