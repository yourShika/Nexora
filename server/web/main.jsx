import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import { api } from './api.js'
import App, { keepInvitation } from './App.jsx'
import './style.css'

// Hell oder dunkel wie im System, über dasselbe Attribut wie in der Desktop-App
const dark = matchMedia('(prefers-color-scheme: dark)')
const theme = () => {
  document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light'
}
theme()
dark.addEventListener('change', theme)

keepInvitation()
const root = createRoot(document.getElementById('root'))
api('GET', '/api/config', undefined, { open: true }).then(
  (config) => root.render(<App config={config} />),
  (e) => root.render(
    <main className="mx-auto grid min-h-[100dvh] max-w-md content-center gap-4 px-5">
      <h1 className="text-2xl font-semibold">Nexora ist nicht erreichbar</h1>
      <p role="alert">{e.message}</p>
      <button type="button" onClick={() => location.reload()} className="rounded-md bg-accent px-3 py-2 font-medium text-white dark:text-bg">Noch einmal versuchen</button>
    </main>,
  ),
)
