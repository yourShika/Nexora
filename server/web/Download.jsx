// Nexora herunterladen und einrichten: auf der Seite /app und in der Einladung für Mitglieder, ohne Anmeldung
import { useCallback, useEffect, useState } from 'react'
import { ArrowSquareOut, DownloadSimple } from '@phosphor-icons/react'
import { api } from './api.js'
import { CopyField, LinkButton, LoadError, Loading, Note } from './ui.jsx'

const GITHUB = 'https://github.com/yourShika/Nexora/releases/latest'
const mb = (bytes) => (bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })

export default function Download() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(() => {
    setError(null)
    api('GET', '/api/app', undefined, { open: true }).then(setData, setError)
  }, [])
  useEffect(load, [load])
  if (error) return <LoadError error={error} onRetry={load} />
  if (!data) return <Loading rows={3} />
  const { installer } = data
  const server = data.server ?? location.origin
  const steps = [
    installer?.preset
      ? 'Öffne die heruntergeladene Datei und installiere Nexora. Benenne die Datei vorher nicht um: In ihrem Namen steht die Adresse des Team-Servers.'
      : 'Öffne die heruntergeladene Datei und installiere Nexora.',
    installer?.preset
      ? <>Starte Nexora und prüfe, ob als Team-Server <strong className="break-words font-medium">{server}</strong> eingetragen ist. Klicke dann auf „Mit Microsoft anmelden“.</>
      : <>Starte Nexora, trage als Team-Server <strong className="break-words font-medium">{server}</strong> ein und klicke auf „Mit Microsoft anmelden“.</>,
    'Fertig. Notizbücher, die andere mit dir teilen, erscheinen dann von selbst.',
  ]
  return (
    <div className="grid gap-5">
      {installer ? (
        <div className="grid gap-1.5">
          <LinkButton kind="primary" href="/api/app/download" download><DownloadSimple size={18} aria-hidden /> Nexora herunterladen</LinkButton>
          <p className="text-center text-muted">Version {installer.version}, {mb(installer.size)} MB, für Windows 10 und 11 (64 Bit)</p>
        </div>
      ) : (
        <>
          <Note>Auf diesem Server liegt kein Installer. Lade Nexora von GitHub und trage die Adresse unten selbst ein.</Note>
          <LinkButton kind="primary" href={GITHUB} rel="noreferrer"><ArrowSquareOut size={18} aria-hidden /> Nexora auf GitHub</LinkButton>
        </>
      )}
      <ol className="grid gap-3">
        {steps.map((text, i) => (
          <li key={i} className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-2">
            <span aria-hidden className="font-medium tabular-nums text-accent">{i + 1}.</span>
            <span>{text}</span>
          </li>
        ))}
      </ol>
      <p className="text-muted">
        Warnt Windows mit „Der Computer wurde durch Windows geschützt“? Der Installer hat noch keine Windows-Signatur. Nur wenn die Datei von dieser Seite stammt: „Weitere Informationen“ und dann „Trotzdem ausführen“. Geht das nicht, hilft dir deine IT.
      </p>
      <CopyField label="Adresse des Team-Servers" value={server} help="Fehlt sie in Nexora, oder hast du Nexora schon? Dann trag sie dort unter Einstellungen, Team-Server ein." />
      {installer && (
        <details className="text-muted">
          <summary className="cursor-pointer rounded hover:text-text">Prüfsumme anzeigen (SHA-256)</summary>
          <p className="mt-2 break-all font-mono text-xs">{installer.sha256}</p>
        </details>
      )}
    </div>
  )
}
