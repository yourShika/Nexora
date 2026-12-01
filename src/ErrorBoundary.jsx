// Stürzt beim Anzeigen etwas ab, kommt diese Seite statt eines leeren Fensters. Der Rest von Nexora bleibt bedienbar
import { Component, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { note, saveDiagnosis } from './errorlog.js'

// Offene Seiten speichern vorher noch, wie beim Beenden über das Tray-Menü
function reload() {
  dispatchEvent(new Event('nexora-quit'))
  setTimeout(() => location.reload(), 800)
}

const BUTTON = 'rounded-md border border-line px-3 py-1.5 hover:bg-hover'

// Ohne onRetry fürs ganze Fenster: dann fehlen Titelleiste und Einstellungen, darum Verschieben, Schließen und Diagnose hier
export function ErrorScreen({ onRetry }) {
  const [message, setMessage] = useState('')
  const whole = !onRetry
  return (
    <div role="alert" data-tauri-drag-region={whole || undefined} className={`grid ${whole ? 'h-dvh' : 'h-full'} place-items-center overflow-y-auto px-6 py-6 text-center`}>
      <div className="max-w-md">
        <h1 className="mb-2 text-lg font-semibold">{!whole ? 'Diese Ansicht lässt sich gerade nicht anzeigen' : 'Nexora ist auf einen Fehler gestoßen'}</h1>
        <p className="mb-4 text-muted">
          Gespeicherte Notizen sind weiter da. Was du in den letzten Sekunden geschrieben hast, fehlt vielleicht.{' '}
          {whole ? 'Hilft Neuladen nicht, speichere die Diagnose. Darin steht nur Technisches, keine Notizen.' : 'Einen technischen Eintrag findest du unter Einstellungen, Daten, wenn er sich speichern ließ.'}
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {!whole && <button onClick={onRetry} className="rounded-md bg-accent px-3 py-1.5 font-medium text-white dark:text-bg">Noch einmal versuchen</button>}
          <button onClick={reload} className={BUTTON}>Nexora neu laden</button>
          {whole && <button onClick={() => saveDiagnosis().then(setMessage, (e) => setMessage(String(e?.message ?? e)))} className={BUTTON}>Diagnose speichern</button>}
          {whole && <button onClick={() => getCurrentWindow().close()} className={BUTTON}>Fenster schließen</button>}
        </div>
        {message && <p role="status" className="mt-3 text-sm">{message}</p>}
      </div>
    </div>
  )
}

// retry: nur eine Ansicht, sie lässt sich noch einmal anzeigen
export default class ErrorBoundary extends Component {
  state = { failed: false }
  static getDerivedStateFromError = () => ({ failed: true })
  componentDidCatch(error) {
    note('ansicht', error)
  }
  render() {
    if (!this.state.failed) return this.props.children
    return <ErrorScreen onRetry={this.props.retry ? () => this.setState({ failed: false }) : undefined} />
  }
}
