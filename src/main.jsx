import { createRoot } from 'react-dom/client'
import { getCurrentWindow } from '@tauri-apps/api/window'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './index.css'
import { applyLook } from './theme.js'
import ErrorBoundary, { ErrorScreen } from './ErrorBoundary.jsx'
import { note, watchErrors } from './errorlog.js'

watchErrors()
applyLook()
// Das Schnellerfassungs-Fenster lädt nur sein Eingabefeld, nicht Editor und Baum
// Snippet-Picker ebenso nur seine Liste
const label = getCurrentWindow().label
const root = createRoot(document.getElementById('root'))
try {
  const { default: Root } = await (label === 'capture' ? import('./Capture.jsx') : label === 'picker' ? import('./Picker.jsx') : import('./App.jsx'))
  root.render(<ErrorBoundary><Root /></ErrorBoundary>)
} catch (e) {
  note('start', e)
  root.render(<ErrorScreen />)
}
