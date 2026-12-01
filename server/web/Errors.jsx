// Technische Fehler von Server und Apps, gleiche zusammengefasst
import { useState } from 'react'
import { api } from './api.js'
import { Button, Confirm, dateTime, Field, LoadError, Loading, Page, useLoad } from './ui.jsx'

const SOURCES = [['', 'Server und Apps'], ['server', 'Nur Server'], ['app', 'Nur Apps']]
const AREAS = {
  api: 'Anfrage', backup: 'Sicherung', mail: 'E-Mail', server: 'Absturz des Servers',
  oberflaeche: 'Oberfläche', ansicht: 'Absturz einer Ansicht', team: 'Abgleich', text: 'Gemeinsamer Text', start: 'Start', programm: 'Absturz im Programm',
}

export default function Errors() {
  const [data, error, reload] = useLoad(() => api('GET', '/api/admin/errors'))
  const [source, setSource] = useState('')
  const [ask, setAsk] = useState(false)
  const list = data?.errors.filter((e) => !source || e.source === source) ?? []
  return (
    <Page title="Fehler" actions={data?.errors.length > 0 && <Button onClick={() => setAsk(true)}>Alle löschen</Button>}>
      <p className="mb-6 max-w-[65ch] text-muted">
        Technische Fehler ohne Inhalte, Personen und Geräte. Gleiche Fehler sind zusammengefasst. Fehler aus den Apps kommen nur an, wenn du das unter Einstellungen, Protokolle einschaltest.
      </p>
      {error ? <LoadError error={error} onRetry={reload} /> : !data ? <Loading rows={5} /> : (
        <>
          <Field label="Quelle" options={SOURCES} value={source} onChange={(e) => setSource(e.target.value)} className="mb-6 max-w-72" />
          {list.length === 0 ? <p className="text-muted">{source ? 'Aus dieser Quelle gibt es keine Fehler.' : 'Es gibt keine Fehler.'}</p> : (
            <ul>
              {list.map((e) => (
                <li key={e.id} className="grid gap-1 border-t border-line py-3 first:border-t-0">
                  <p className="break-words font-medium">{e.source === 'app' ? 'App' : 'Server'}, {AREAS[e.area] ?? e.area}: {[e.kind, e.code].filter(Boolean).join(' ')}</p>
                  {e.message && <p className="break-words">{e.message}</p>}
                  {e.place && <p className="break-all font-mono text-[13px] text-muted">{e.place}</p>}
                  <p className="text-muted">
                    {e.count === 1 ? `Einmal, ${dateTime(e.lastAt)}` : `${e.count}-mal, zuerst ${dateTime(e.firstAt)}, zuletzt ${dateTime(e.lastAt)}`}{e.version && `, Nexora ${e.version}`}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {ask && (
        <Confirm
          title="Alle Fehler löschen" text="Die Liste wird geleert, auch die Fehler aus den Apps. Die Protokolle auf den PCs und die Ausgabe des Containers bleiben. Das Löschen steht im Protokoll."
          action="Löschen" danger run={async () => (await api('DELETE', '/api/admin/errors'), await reload())} onClose={() => setAsk(false)}
        />
      )}
    </Page>
  )
}
