// Protokoll: wer wann was geändert hat
import { useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { Button, dateTime, Field, LoadError, Loading, Note, Page } from './ui.jsx'

const AREAS = [['', 'Alle Bereiche'], ['user', 'Benutzer'], ['invite', 'Einladungen'], ['notebook', 'Notizbücher'], ['settings', 'Einstellungen'], ['backup', 'Sicherung']]
const ACTIONS = {
  'user.bootstrap': 'Erster Administrator', 'user.join': 'Zugang erhalten', 'user.role': 'Rolle geändert', 'user.status': 'Zugang geändert', 'user.device': 'Gerät abgemeldet',
  'invite.create': 'Einladung erstellt', 'invite.resend': 'Einladung erneut gesendet', 'invite.revoke': 'Einladung beendet',
  'invite.accept': 'Einladung angenommen', 'invite.pending': 'Einladung mit anderem Konto angenommen', 'invite.confirm': 'Einladung bestätigt',
  'notebook.create': 'Notizbuch geteilt', 'notebook.end': 'Teilen beendet', 'notebook.share': 'Recht geändert', 'notebook.owner': 'Inhaber gewechselt',
  'settings.access': 'Einstellung geändert', 'settings.smtp': 'Einstellung geändert', 'settings.backup': 'Einstellung geändert',
  'settings.mailtest': 'Testmail', 'backup.run': 'Sicherung',
}

export default function Audit() {
  const [area, setArea] = useState('')
  const [q, setQ] = useState('')
  const [page, setPage] = useState(null)
  const [error, setError] = useState(null)
  const [more, setMore] = useState({})
  const current = useRef(0) // nur die neueste Anfrage zählt, ältere Antworten werden verworfen

  const fetchPage = (before) => api('GET', `/api/admin/audit?${new URLSearchParams({ area, q, ...(before && { before }) })}`)
  async function load() {
    const mine = ++current.current
    setError(null)
    setMore({})
    try {
      const result = await fetchPage()
      if (mine === current.current) setPage(result)
    } catch (e) {
      if (mine === current.current) setError(e)
    }
  }
  useEffect(() => {
    const timer = setTimeout(load, q ? 250 : 0)
    return () => clearTimeout(timer)
  }, [area, q])

  async function loadMore() {
    const mine = current.current
    setMore({ busy: true })
    try {
      const next = await fetchPage(page.entries.at(-1).id)
      if (mine !== current.current) return
      setPage({ ...next, entries: [...page.entries, ...next.entries] })
      setMore({})
    } catch (e) {
      if (mine === current.current) setMore({ error: e })
    }
  }

  return (
    <Page title="Protokoll">
      <div className="mb-6 grid gap-4 sm:grid-cols-2">
        <Field label="Bereich" options={AREAS} value={area} onChange={(e) => setArea(e.target.value)} />
        <Field label="Suchen" type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {error ? <LoadError error={error} onRetry={load} /> : !page ? <Loading rows={6} /> : page.entries.length === 0 ? (
        <p className="text-muted">{area || q ? 'Kein Eintrag passt zu diesem Filter.' : 'Noch keine Einträge. Hier erscheinen Änderungen an Benutzern, Einladungen, Notizbuch-Rechten und Einstellungen.'}</p>
      ) : (
        <>
          <ul>
            {page.entries.map((e) => (
              <li key={e.id} className="grid gap-x-6 gap-y-1 border-t border-line py-3 first:border-t-0 sm:grid-cols-[11rem_minmax(0,1fr)]">
                <time dateTime={e.at} className="text-muted tabular-nums">{dateTime(e.at)}</time>
                <div className="min-w-0 break-words">
                  <p><span className="font-medium">{ACTIONS[e.action] ?? e.action}</span>{e.target && `: ${e.target}`}</p>
                  {e.detail && <p className="text-muted">{e.detail}</p>}
                  <p className="text-muted">Von {e.actor}</p>
                </div>
              </li>
            ))}
          </ul>
          {more.error && <Note kind="error">{more.error.message}</Note>}
          {page.more && <Button className="mt-4" busy={more.busy} onClick={loadMore}>{more.busy ? 'Wird geladen' : 'Ältere anzeigen'}</Button>}
        </>
      )}
    </Page>
  )
}
