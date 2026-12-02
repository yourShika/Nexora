// Protokoll: wer wann was geändert hat
import { useEffect, useRef, useState } from 'react'
import { api } from './api.js'
import { DownloadSimple } from '@phosphor-icons/react'
import { Button, dateTime, Field, LoadError, Loading, Note, Page } from './ui.jsx'

const AREAS = [['', 'Alle Bereiche'], ['user', 'Benutzer'], ['invite', 'Einladungen'], ['notebook', 'Notizbücher'], ['settings', 'Einstellungen'], ['backup', 'Sicherung'], ['audit', 'Protokoll'], ['errors', 'Fehler']]
const ACTIONS = {
  'user.bootstrap': 'Erster Administrator', 'user.join': 'Zugang erhalten', 'user.role': 'Rolle geändert', 'user.status': 'Zugang geändert', 'user.device': 'Gerät abgemeldet', 'user.signin': 'Neues Gerät',
  'invite.create': 'Einladung erstellt', 'invite.resend': 'Einladung erneut gesendet', 'invite.revoke': 'Einladung beendet',
  'invite.accept': 'Einladung angenommen', 'invite.pending': 'Einladung mit anderem Konto angenommen', 'invite.confirm': 'Einladung bestätigt',
  'notebook.create': 'Notizbuch geteilt', 'notebook.end': 'Teilen beendet', 'notebook.share': 'Recht geändert', 'notebook.owner': 'Inhaber gewechselt',
  'settings.access': 'Einstellung geändert', 'settings.smtp': 'Einstellung geändert', 'settings.backup': 'Einstellung geändert',
  'settings.logs': 'Einstellung geändert', 'audit.cleanup': 'Alte Einträge gelöscht', 'audit.export': 'Protokoll exportiert', 'errors.clear': 'Fehler gelöscht',
  'settings.mailtest': 'Testmail', 'backup.run': 'Sicherung', 'settings.files': 'Einstellung geändert', 'files.clean': 'Dateien gelöscht',
}

// Anfang des Tages in der Zeitzone des Browsers; plus zählt Tage dazu
const dayStart = (day, plus = 0) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d + plus).toISOString()
}

export default function Audit() {
  const [area, setArea] = useState('')
  const [q, setQ] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [csv, setCsv] = useState({})
  const [page, setPage] = useState(null)
  const [error, setError] = useState(null)
  const [more, setMore] = useState({})
  const current = useRef(0) // nur die neueste Anfrage zählt, ältere Antworten werden verworfen

  const filter = (extra) => new URLSearchParams({ area, q, ...(from && { from: dayStart(from) }), ...(to && { to: dayStart(to, 1) }), ...extra })
  const filtered = area || q || from || to
  const fetchPage = (before) => api('GET', `/api/admin/audit?${filter(before && { before })}`)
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
  }, [area, q, from, to])

  async function download() {
    setCsv({ busy: true })
    try {
      const { csv: text, count, more: cut } = await api('POST', `/api/admin/audit/export?${filter()}`)
      const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
      const a = document.createElement('a')
      Object.assign(a, { href: url, download: 'nexora-protokoll.csv' }).click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      setCsv({ ok: cut ? `Die neuesten ${count} Einträge sind exportiert. Für ältere grenze den Zeitraum ein.` : count === 1 ? 'Ein Eintrag ist exportiert.' : `${count} Einträge sind exportiert.` })
    } catch (e) {
      setCsv({ error: e })
    }
  }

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
    <Page title="Protokoll" actions={<Button busy={csv.busy} onClick={download}><DownloadSimple size={16} aria-hidden /> {csv.busy ? 'Wird exportiert' : 'Als CSV exportieren'}</Button>}>
      <div className="mb-6 grid gap-4 sm:grid-cols-2">
        <Field label="Bereich" options={AREAS} value={area} onChange={(e) => setArea(e.target.value)} />
        <Field label="Suchen" type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
        <Field label="Von" type="date" max={to || undefined} value={from} onChange={(e) => setFrom(e.target.value)} />
        <Field label="Bis" type="date" min={from || undefined} value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      {(csv.ok || csv.error) && <div className="mb-6"><Note kind={csv.error ? 'error' : 'ok'}>{csv.error?.message ?? csv.ok}</Note></div>}
      {error ? <LoadError error={error} onRetry={load} /> : !page ? <Loading rows={6} /> : page.entries.length === 0 ? (
        <p className="text-muted">{filtered ? 'Kein Eintrag passt zu diesem Filter.' : 'Noch keine Einträge. Hier erscheinen Änderungen an Benutzern, Einladungen, Notizbuch-Rechten und Einstellungen.'}</p>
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
