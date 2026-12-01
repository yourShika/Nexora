// Rahmen der Weboberfläche: Anmeldung, Einladung, Navigation nach Rolle
import { useCallback, useEffect, useState } from 'react'
import { ArrowClockwise, ClockCounterClockwise, DownloadSimple, Gauge, GearSix, Notebook, List, SignOut, UserCircle, UsersThree, Warning, X } from '@phosphor-icons/react'
import icon from '../../src-tauri/icons/icon.svg'
import { api } from './api.js'
import Audit from './Audit.jsx'
import { login, logout, SignedOut, startAuth } from './auth.js'
import Download from './Download.jsx'
import Errors from './Errors.jsx'
import Notebooks from './Notebooks.jsx'
import Overview from './Overview.jsx'
import Settings from './Settings.jsx'
import { signInError } from './signin.js'
import { Button, CopyField, dateTime, LinkButton, Loading, Note, Page, ROLES } from './ui.jsx'
import Users from './Users.jsx'

const INVITE = 'nexora-einladung'
const APP = '/app' // Download der Desktop-App, ohne Anmeldung
const PAGES = {
  '/uebersicht': ['Übersicht', Gauge, true],
  '/konto': ['Mein Konto', UserCircle],
  '/notizbuecher': ['Notizbücher', Notebook],
  '/benutzer': ['Benutzer', UsersThree, true],
  '/einstellungen': ['Einstellungen', GearSix, true],
  '/protokoll': ['Protokoll', ClockCounterClockwise, true],
  '/fehler': ['Fehler', Warning, true],
}

// Die Einladung steht hinter #, geht so an keinen Server und verschwindet gleich aus der Adresszeile.
// Sie wartet im Tab, bis die Microsoft-Anmeldung zurückkommt
export function keepInvitation() {
  if (location.pathname !== '/einladung' || !location.hash) return
  sessionStorage.setItem(INVITE, location.hash.slice(1))
  history.replaceState(null, '', '/einladung')
}

export default function App({ config }) {
  const [state, setState] = useState({ view: 'loading' })
  const [path, setPath] = useState(location.pathname)

  const go = useCallback((to) => {
    history.pushState(null, '', to)
    setPath(to)
    scrollTo(0, 0)
  }, [])
  useEffect(() => {
    const back = () => setPath(location.pathname)
    addEventListener('popstate', back)
    return () => removeEventListener('popstate', back)
  }, [])

  const enter = useCallback(async () => {
    setState({ view: 'loading' })
    try {
      setState({ view: 'ready', me: await api('GET', '/api/me') })
    } catch (e) {
      setState(e instanceof SignedOut || e.status === 401 ? { view: 'login', error: e.message } : e.status === 403 ? { view: 'denied', error: e } : { view: 'error', error: e })
    }
  }, [])

  useEffect(() => {
    startAuth(config).then(
      (account) => {
        if (sessionStorage.getItem(INVITE)) setState({ view: 'invite', account })
        else if (account) enter()
        else setState({ view: 'login' })
      },
      (e) => (console.error(e), setState({ view: 'login', error: signInError(e) })),
    )
  }, [config, enter])

  // Mitglieder arbeiten in der App: für sie geht es nach dem Annehmen mit dem Download weiter
  function inviteDone(to = '/konto') {
    sessionStorage.removeItem(INVITE)
    history.replaceState(null, '', to)
    setPath(to)
  }

  if (path === APP) return <Gate title="Nexora installieren"><Download /></Gate>
  if (state.view === 'loading') return <Gate title="Nexora"><Loading rows={2} /></Gate>
  if (state.view === 'login') return <Login error={state.error} />
  if (state.view === 'invite') return <Invite account={state.account} onDone={(me) => (inviteDone(me.status === 'active' && me.role !== 'admin' ? APP : '/konto'), enter())} onSkip={() => (inviteDone(), state.account ? enter() : setState({ view: 'login' }))} />
  if (state.view === 'denied') return <Denied error={state.error} onRetry={enter} />
  if (state.view === 'error') {
    return (
      <Gate title="Nexora ist nicht erreichbar">
        <Note kind="error">{state.error.message}</Note>
        <Button kind="primary" onClick={enter}><ArrowClockwise size={16} aria-hidden /> Noch einmal versuchen</Button>
      </Gate>
    )
  }
  const { me } = state
  const allowed = Object.entries(PAGES).filter(([, p]) => !p[2] || me.role === 'admin').map(([p]) => p)
  const here = allowed.includes(path) ? path : allowed.includes('/uebersicht') && path === '/' ? '/uebersicht' : '/konto'
  return (
    <Shell me={me} here={here} pages={allowed} go={go}>
      {here === '/uebersicht' ? <Overview go={go} /> : here === '/notizbuecher' ? <Notebooks me={me} /> : here === '/benutzer' ? <Users me={me} onMeChanged={enter} /> : here === '/einstellungen' ? <Settings me={me} /> : here === '/protokoll' ? <Audit /> : here === '/fehler' ? <Errors /> : <Account me={me} />}
    </Shell>
  )
}

function Gate({ title, children }) {
  useEffect(() => {
    document.title = title === 'Nexora' ? title : `${title} - Nexora`
  }, [title])
  return (
    <main className="mx-auto grid min-h-[100dvh] w-full max-w-md content-center gap-5 px-5 py-10">
      <img src={icon} alt="" className="size-11" />
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      {children}
    </main>
  )
}

function SignIn({ other = false, kind = 'primary', children }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function start() {
    setBusy(true)
    setError('')
    try {
      await login(other)
    } catch (e) {
      console.error(e)
      setError('Die Microsoft-Anmeldung lässt sich nicht öffnen. Prüfe die Verbindung zu login.microsoftonline.com.')
      setBusy(false)
    }
  }
  return (
    <>
      {error && <Note kind="error">{error}</Note>}
      <Button kind={kind} busy={busy} onClick={start}>{children}</Button>
    </>
  )
}

function Login({ error }) {
  return (
    <Gate title="Bei Nexora anmelden">
      <p className="text-muted">Hier verwaltest du den Team-Server. Deine Notizen schreibst du in der Desktop-App.</p>
      {error && <Note kind="error">{error}</Note>}
      <SignIn>Mit Microsoft anmelden</SignIn>
      <LinkButton href={APP}><DownloadSimple size={16} aria-hidden /> Nexora für Windows herunterladen</LinkButton>
    </Gate>
  )
}

const DENIED = {
  not_invited: 'Noch kein Zugang',
  pending: 'Wartet auf Bestätigung',
  blocked: 'Zugang gesperrt',
}
function Denied({ error, onRetry }) {
  return (
    <Gate title={DENIED[error.code] ?? 'Kein Zugang'}>
      <p>{error.message}</p>
      {error.code !== 'blocked' && <Button kind="primary" onClick={onRetry}><ArrowClockwise size={16} aria-hidden /> Noch einmal prüfen</Button>}
      <SignIn other kind="normal">Anderes Konto verwenden</SignIn>
      <Button onClick={logout}><SignOut size={16} aria-hidden /> Abmelden</Button>
    </Gate>
  )
}

function Invite({ account, onDone, onSkip }) {
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const token = sessionStorage.getItem(INVITE)
  const load = useCallback(() => {
    setError(null)
    api('POST', '/api/invitations/preview', { token }, { open: true }).then(setPreview, setError)
  }, [token])
  useEffect(load, [load])
  async function accept() {
    setBusy(true)
    setError(null)
    try {
      onDone(await api('POST', '/api/invitations/accept', { token }))
    } catch (e) {
      setError(e)
      setBusy(false)
    }
  }
  const gone = error?.code === 'invite_gone' || error?.code === 'blocked'
  // Mitglieder brauchen nur die App, dort gilt die Einladung von selbst. Annehmen im Browser bleibt für abweichende Adressen
  if (preview?.role === 'member' && !account && !gone) {
    return (
      <Gate title="Willkommen bei Nexora">
        {error && <Note kind="error">{error.message}</Note>}
        <p>{preview.invitedBy} hat dich eingeladen. Die Einladung gilt bis {dateTime(preview.expiresAt)}. Melde dich in Nexora mit dem Microsoft-Konto an, dessen Adresse eingeladen wurde.</p>
        <Download />
        <details>
          <summary className="cursor-pointer rounded text-muted hover:text-text">Du meldest dich mit einer anderen Adresse oder als Gast an?</summary>
          <div className="mt-3 grid gap-3">
            <p className="text-muted">Nimm die Einladung dann hier im Browser an. Passt die Adresse nicht zur Einladung, muss ein Administrator sie noch bestätigen.</p>
            <SignIn kind="normal">Mit Microsoft anmelden</SignIn>
          </div>
        </details>
      </Gate>
    )
  }
  return (
    <Gate title={gone ? 'Einladung nicht gültig' : 'Einladung zu Nexora'}>
      {error && <Note kind="error">{error.message}</Note>}
      {gone ? (
        <>
          {error.code === 'invite_gone' && <p>Hast du dich in Nexora schon angemeldet, brauchst du sie nicht mehr. Du kannst die App hier noch einmal herunterladen.</p>}
          {error.code === 'invite_gone' && <LinkButton kind="primary" href={APP}><DownloadSimple size={16} aria-hidden /> Nexora herunterladen</LinkButton>}
          <Button onClick={onSkip}>Zur Anmeldung im Browser</Button>
        </>
      ) : !preview ? (error ? <Button onClick={load}><ArrowClockwise size={16} aria-hidden /> Noch einmal versuchen</Button> : <Loading rows={1} />) : (
        <>
          <p>{preview.invitedBy} hat dich eingeladen. Die Einladung gilt einmal und bis {dateTime(preview.expiresAt)}.</p>
          {account ? (
            <>
              <p className="break-words">Angemeldet als <strong className="font-medium">{account.username}</strong></p>
              <Button kind="primary" busy={busy} onClick={accept}>{busy ? 'Wird angenommen' : 'Einladung annehmen'}</Button>
              {error instanceof SignedOut && <SignIn kind="normal">Neu anmelden</SignIn>}
              <SignIn other kind="normal">Anderes Konto verwenden</SignIn>
            </>
          ) : <SignIn>Mit Microsoft anmelden</SignIn>}
        </>
      )}
    </Gate>
  )
}

function Shell({ me, here, pages, go, children }) {
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [here])
  const link = (path) => {
    const [label, Icon] = PAGES[path]
    const on = path === here
    return (
      <a
        key={path} href={path} aria-current={on ? 'page' : undefined}
        onClick={(e) => !(e.ctrlKey || e.metaKey || e.shiftKey || e.button) && (e.preventDefault(), setOpen(false), go(path))}
        className={`flex min-h-10 items-center gap-2.5 rounded-md px-3 ${on ? 'bg-accent-soft font-medium text-accent' : 'hover:bg-hover'}`}
      >
        <Icon size={18} aria-hidden /> {label}
      </a>
    )
  }
  return (
    <div className="min-h-[100dvh] md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      <a href="#inhalt" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-raised focus:p-3">Zum Inhalt</a>
      <div className="border-b border-line bg-side md:sticky md:top-0 md:flex md:h-[100dvh] md:flex-col md:border-b-0 md:border-r">
        <div className="flex h-14 items-center gap-2.5 px-4 md:h-16">
          <img src={icon} alt="" className="size-7" />
          <span className="font-semibold">Nexora</span>
          <button type="button" aria-label={open ? 'Menü schließen' : 'Menü öffnen'} aria-expanded={open} aria-controls="menue" onClick={() => setOpen(!open)} className="ml-auto grid size-10 place-items-center rounded-md hover:bg-hover md:hidden">
            {open ? <X size={20} aria-hidden /> : <List size={20} aria-hidden />}
          </button>
        </div>
        <div id="menue" className={`${open ? 'flex' : 'hidden'} flex-1 flex-col gap-4 px-2 pb-3 md:flex`}>
          <nav aria-label="Hauptmenü" className="grid gap-1">{pages.map(link)}</nav>
          <div className="mt-auto border-t border-line pt-3">
            <p className="truncate px-3 font-medium">{me.name}</p>
            <p className="mb-2 px-3 text-muted">{ROLES[me.role]}</p>
            <button type="button" onClick={logout} className="flex min-h-10 w-full items-center gap-2.5 rounded-md px-3 hover:bg-hover"><SignOut size={18} aria-hidden /> Abmelden</button>
          </div>
        </div>
      </div>
      <div id="inhalt" tabIndex={-1} className="min-w-0 outline-none">{children}</div>
    </div>
  )
}

function Account({ me }) {
  return (
    <Page title="Mein Konto">
      <div className="grid max-w-2xl gap-8">
        <dl className="grid gap-4 sm:grid-cols-2">
          {[['Name', me.name], ['Anmeldename', me.email ?? 'Nicht bekannt'], ['Rolle', ROLES[me.role]]].map(([term, value]) => (
            <div key={term} className="min-w-0">
              <dt className="text-muted">{term}</dt>
              <dd className="break-words font-medium">{value}</dd>
            </div>
          ))}
        </dl>
        <CopyField label="Adresse für die Desktop-App" value={location.origin} help="Trage sie in Nexora unter Einstellungen, Team-Server ein und melde dich dort an." />
        <LinkButton href={APP} className="justify-self-start"><DownloadSimple size={16} aria-hidden /> Nexora für Windows herunterladen</LinkButton>
      </div>
    </Page>
  )
}
