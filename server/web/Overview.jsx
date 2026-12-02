// Übersicht für Administratoren: zuerst, was zu tun ist, dann der Stand
import { api } from './api.js'
import { dateTime, LinkButton, LoadError, Loading, Note, Page, size, useLoad } from './ui.jsx'

export default function Overview({ go }) {
  const [data, error, reload] = useLoad(() => api('GET', '/api/admin/overview'))
  const open = (page) => (e) => !(e.ctrlKey || e.metaKey || e.shiftKey || e.button) && (e.preventDefault(), go(page))
  const { backup, storage } = data ?? {}
  return (
    <Page title="Übersicht">
      {error ? <LoadError error={error} onRetry={reload} /> : !data ? <Loading rows={5} /> : (
        <div className="grid gap-8">
          <section aria-labelledby="hinweise">
            <h2 id="hinweise" className="mb-3 text-lg font-semibold">Hinweise</h2>
            {data.hints.length === 0 ? <Note kind="ok">Alles in Ordnung, es gibt nichts zu tun.</Note> : (
              <ul>
                {data.hints.map((h) => (
                  <li key={h.text} className="flex flex-wrap items-center justify-between gap-3 border-t border-line py-3 first:border-t-0">
                    <span className="min-w-0 flex-1 basis-64 break-words">{h.text}</span>
                    {h.page && <LinkButton href={h.page} aria-label={`Ansehen: ${h.text}`} onClick={open(h.page)}>Ansehen</LinkButton>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="stand">
            <h2 id="stand" className="mb-3 text-lg font-semibold">Stand</h2>
            <dl className="grid gap-4 sm:grid-cols-2">
              {[
                ['Version des Servers', data.version],
                ['Aktive Konten', data.users],
                ['Geräte in den letzten 30 Tagen', data.devices],
                ['Team-Notizbücher', data.notebooks],
                ['Letzte Sicherung', !backup ? 'Noch keine' : `${dateTime(backup.at)}, ${backup.ok ? size(backup.size) : 'fehlgeschlagen'}`],
                ['Datenbank', size(storage.database)],
                ['Sicherungen der Datenbank', size(storage.backups)],
                ['Bilder und Anhänge', size(storage.files)],
                ['Bilder und Anhänge in Sicherungen', size(storage.copies)],
                ['Freier Speicherplatz', storage.free === null ? 'Nicht bekannt' : size(storage.free)],
              ].map(([term, value]) => (
                <div key={term} className="min-w-0">
                  <dt className="text-muted">{term}</dt>
                  <dd className="break-words font-medium">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-4 max-w-[65ch] text-muted">Geräte erscheinen hier erst ab Nexora 0.63.0. In den Sicherungen zählen nur Dateien, die nicht mehr im Datenordner liegen. Die übrigen teilen sich den Platz mit ihm.</p>
          </section>
        </div>
      )}
    </Page>
  )
}
