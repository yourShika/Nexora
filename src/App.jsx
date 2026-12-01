import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { enable as enableAutostart } from '@tauri-apps/plugin-autostart'
import { emit, emitTo, listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { invoke } from '@tauri-apps/api/core'
import { AppWindow, PushPin, X } from '@phosphor-icons/react'
import { closeWindow, label, openWindow as openPageWindow, restoreWindows, windowKey, windowPage } from './windows.js'
import * as db from './db.js'
import { CANVAS } from './free.js'
import Sidebar, { Rail } from './Sidebar.jsx'
import Page from './Page.jsx'
import DatabaseView from './Database.jsx'
import { Overview, TrashView } from './Overview.jsx'
import { Inbox, Today } from './Rows.jsx'
import Snippets from './Snippets.jsx'
import Settings from './Settings.jsx'
import Search from './Search.jsx'
import { MeetingDialog, MeetingDone, SpeechBar } from './Speech.jsx'
import { slashApp } from './SlashMenu.jsx'
import { HOTKEYS, bindHotkeys, hotkeyLabel } from './hotkey.js'
import { maskSecrets, secretSpans } from './secrets.js'
import SecretDialog from './SecretDialog.jsx'
import { isPermissionGranted } from '@tauri-apps/plugin-notification'
import { checkReminders, message, sendNotification } from './notify.js'
import { bmpToPng, importImage, initImages, saveImageBytes } from './images.js'
import { describeReport, hash, link as oneNoteLink, syncNotebook } from './onenote.js'
import { pushNotebook } from './onenote-write.js'
import { desiredEvents, followUpMail, pushDue, readEvents } from './outlook.js'
import Journal from './Journal.jsx'
import Stats from './Stats.jsx'
import Print, { PrintAsk } from './Print.jsx'
import OneNoteConnect, { OneNoteProgress } from './OneNote.jsx'
import { VaultPicker, VaultUnlock, setVaultPicker, vault } from './Vault.jsx'
import { htmlToMarkdown, jsonToHtml, markdownToJson } from './Editor.jsx'
import { indexText } from './ocr.js'
import { loadBackupSettings, maybeBackup, runBackup } from './backup.js'
import { findUpdate, installUpdate } from './updates.js'
import Tabs, { VIEWS } from './Tabs.jsx'
import * as T from './tabs.js'
import TitleBar from './TitleBar.jsx'
import { useWindowIcon } from './AppIcon.jsx'
import News from './News.jsx'
import Setup, { Tour } from './Setup.jsx'
import Jobs from './Jobs.jsx'
import { useJobs } from './useJobs.js'
import { applyCreated, applyRules, dueChanges, pruneSeen, ruleTitle } from './rules.js'
import { EXAMPLE_ROWS, HELP_PAGE, HELP_TITLE, SEED_BOOK, SEED_SECTION, WELCOME, tourStations } from './setup.js'
import { getVersion } from '@tauri-apps/api/app'
import { appConfigDir, homeDir, join } from '@tauri-apps/api/path'
import { assignedMessage, hasAccount, isMine, renameIn, withIds } from './assigned.js'
import { peopleList, personsOf } from './people.js'
import { getLook, loadLook, motionOn, setLook, useLook } from './theme.js'
import { COMMENT_DEFAULTS, dayOf, daysBetween, describe, emptyConfig, fieldsOf, formatDate, isDone, lopConfig, nextDate, shiftDate, statusField, today, toggleDone } from './fields.js'
import CalendarView from './Calendar.jsx'
import { CalendarBlank } from '@phosphor-icons/react'
import { parseQuick, quickName } from './quick.js'
import { setMentionData } from './mentions.js'
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog'
import { buildExport, decodeText, importedPage, packNotebook, safeName, unpackNotebook } from './io.js'
import { IMAGE, planImport } from './interop.js'
import { syncVault } from './obsidian.js'
import ShareDialog from './Share.jsx'
import { membersOf, refreshMembers, team as teamServer, useAssigned, useMembers, useTeam } from './team.js'
import ErrorBoundary from './ErrorBoundary.jsx'
import { oneMessage } from './bulk.js'
import { NoticesDialog, ShortcutsDialog } from './InfoDialogs.jsx'
import { note } from './errorlog.js'
import { sendErrors } from './errorsend.js'
import { setLinkData } from './Links.jsx'
import { AppContext } from './ctx.js'

const DEFAULT_TITLE = { notebook: 'Neues Notizbuch', section: 'Neuer Abschnitt', page: '', database: 'Neue Liste', row: '' }
// Wohin etwas im Baum darf (null = oberste Ebene)
// Abschnitte dürfen in Abschnitten liegen (wie Abschnittsgruppen in OneNote)
// Seiten und Listen dürfen auch direkt im Notizbuch liegen (ohne Abschnitt)
const PARENTS = { notebook: [null], section: ['notebook', 'section'], page: ['notebook', 'section', 'page'], database: ['notebook', 'section', 'page'] }

// Obsidian-Ordner über Tauri; touched sammelt Seiten, die der Abgleich aus Dateien geändert hat
function vaultApi(touched) {
  const path = (root, rel) => `${root}\\${rel.replaceAll('/', '\\')}`
  return {
    list: (root) => invoke('list_folder', { root }),
    read: async (root, rel) => decodeText(new Uint8Array(await invoke('read_text_file', { path: path(root, rel) }))),
    write: (root, rel, content) => invoke('obsidian_write', { root, rel, content }),
    rename: (root, from, to) => invoke('obsidian_rename', { root, from, to }),
    copyIn: (root, src, rel) => invoke('obsidian_copy', { root, src, rel }),
    importImage: (root, rel) => importImage(path(root, rel)),
    importFile: (root, rel) => invoke('import_attachment', { source: path(root, rel), id: crypto.randomUUID(), name: null }),
    all: db.allNodes,
    create: db.create,
    update: db.update,
    reserve: db.reserveNumbers,
    loadBody: db.loadBody,
    changed: (id) => touched.add(id),
    day: () => new Date().toLocaleDateString('de-DE'),
  }
}
// Abgleiche nacheinander: Zeitplan und Verbinden dürfen sich nicht überholen (sonst doppelte Seiten)
let vaultChain = Promise.resolve()
const queueVault = (fn) => (vaultChain = vaultChain.then(fn, fn))

function loadExpanded() {
  try {
    return new Set(JSON.parse(localStorage.getItem('expanded') || '[]'))
  } catch {
    return new Set()
  }
}

// Baum aus nicht gelöschten Knoten; Kinder eines gelöschten Knotens verschwinden mit.
// Punkte (rows) stehen nicht im Baum, sondern in ihrer Liste bzw. im Eingang (parent null).
function buildTree(nodes) {
  const byParent = new Map()
  for (const n of nodes) {
    if (n.deleted_at) continue
    const key = n.parent_id ?? null
    byParent.set(key, [...(byParent.get(key) ?? []), n])
  }
  for (const list of byParent.values()) list.sort((a, b) => a.sort - b.sort)
  const alive = new Map()
  // Bereich (Arbeit/Privat) steht am obersten Knoten, alles darunter erbt ihn
  const areas = new Map()
  const walk = (parent, area) =>
    (byParent.get(parent) ?? []).forEach((n) => {
      alive.set(n.id, n)
      areas.set(n.id, area ?? (n.area || 'arbeit'))
      walk(n.id, areas.get(n.id))
    })
  walk(null)
  const kids = (id) => (byParent.get(id) ?? []).filter((n) => n.kind !== 'row')
  return { alive, roots: kids(null), children: kids, rows: (id) => (byParent.get(id) ?? []).filter((n) => n.kind === 'row'), areaOf: (id) => areas.get(id) }
}

export default function App() {
  const [nodes, setNodes] = useState(null)
  useWindowIcon(!windowPage)
  // Reiter wie im Browser (tabs.js); die offene Seite ist die des aktiven Reiters
  const [tabState, setTabState] = useState({ tabs: [], active: null })
  const tabsRef = useRef(tabState)
  const tabKeys = useRef(null)
  // Strg+Z außerhalb des Textes (siehe remember): Schritte zum Rückgängigmachen und Wiederholen
  const history = useRef({ done: [], undone: [] })
  const tick = useRef({ n: 0, armed: false })
  const undoKeys = useRef(null)
  const current = windowPage ?? T.activeTab(tabState)?.view ?? null
  // Reiter ändern; wechselt dabei die sichtbare Seite, blendet sie weich über (View Transition, nur der Inhalt, index.css).
  // tabsRef gleich setzen, damit mehrere Änderungen hintereinander aufeinander aufbauen
  const changeTabs = useCallback((fn) => {
    const before = tabsRef.current
    const next = fn(before)
    if (next === before) return
    tabsRef.current = next
    const go = () => setTabState(tabsRef.current)
    if (T.activeTab(next)?.view === T.activeTab(before)?.view || !document.startViewTransition || !motionOn()) return go()
    document.startViewTransition(() => flushSync(go))
  }, [])
  // Navigieren im aktiven Reiter (wie ein Link im Browser)
  const setCurrent = useCallback((id) => changeTabs((s) => T.navigate(s, id)), [changeTabs])
  const [fresh, setFresh] = useState(null)
  const [renaming, setRenaming] = useState(null)
  const [expanded, setExpanded] = useState(loadExpanded)
  const [error, setError] = useState('')
  const [focusMode, setFocusMode] = useState(false)
  const [printing, setPrinting] = useState(null) // { ask: Seite, count } oder { pages }
  const look = useLook()
  const [settingsTab, setSettingsTab] = useState('allgemein')
  const [area, setArea] = useState('arbeit') // aktiver Bereich: 'arbeit' | 'privat'
  const [peopleSaved, setPeopleSaved] = useState([]) // Personenliste mit Farben (Einstellung "personen")
  const [profile, setProfile] = useState({ name: '', color: 'petrol' }) // Benutzer-Anzeige unten links (Einstellung "profil")
  const [news, setNews] = useState(null) // Version, deren Neuigkeiten gerade offen sind
  const [setup, setSetup] = useState(null) // Einrichtung offen: { first, server } (first = neue Installation, server = schon eingetragener Team-Server)
  // Adresse des Team-Servers aus dem Namen des Installers (team_preset): nur, wenn noch keine gespeichert ist.
  // Angemeldet wird nie von selbst. Gibt die eingetragene Adresse zurück
  async function presetServer(first) {
    const saved = await db.getSetting('team-server')
    const server = saved || windowPage ? null : await invoke('team_preset').catch(() => null)
    if (!server) return saved
    await db.setSetting('team-server', server)
    if (!first) setNotice({ text: `Der Team-Server ${server} ist jetzt eingetragen. Gehört die Adresse zu deiner Firma, melde dich dort an.`, label: 'Team-Server', run: () => slashApp.current?.openTeamSettings() })
    return server
  }
  const [tour, setTour] = useState(null) // Rundgang läuft: { stations, back } (back = Ansicht davor)
  const [appVersion, setAppVersion] = useState('')
  const areaValue = area === 'privat' ? 'privat' : null // so steht er am obersten Knoten
  const [notice, setNotice] = useState('')
  const [oneNote, setOneNote] = useState(null) // offen: { busy: Fortschrittstext }
  const syncing = useRef(false)
  const stopSync = useRef(false)
  const oneNoteSyncRef = useRef(null)
  // laufender OneNote-Abgleich: { id, title, text, done, total, silent, finished, error }
  const [oneNoteRun, setOneNoteRun] = useState(null)
  const [vaultAsk, setVaultAsk] = useState(null) // Entsperren offen: { status, resolve }
  const [vaultPick, setVaultPick] = useState(null) // Auswahl offen: { resolve }
  const [vaultOpen, setVaultOpen] = useState(false)
  // Outlook: was eingeschaltet ist, letzter Abgleich; Termine nur im Speicher
  const [outlook, setOutlook] = useState({ push: false, read: false, busy: false, last: '', error: '' })
  const [events, setEvents] = useState([])
  const outlookOpts = useRef(outlook)
  outlookOpts.current = outlook
  const outlookRunning = useRef(false)

  // Entsperrt? Sonst nach dem Master-Passwort fragen. false bei Abbruch oder wenn bw fehlt bzw. nicht angemeldet ist
  async function unlockVault() {
    let status
    try {
      status = await vault.status()
    } catch (e) {
      setError(`Tresor: ${e}`)
      return false
    }
    if (status.status === 'unlocked') return setVaultOpen(true), true
    if (status.status === 'missing') return setError('Die Bitwarden-CLI (bw) ist nicht installiert, siehe Einstellungen → Tresor.'), false
    if (status.status === 'unauthenticated') return setError('bw ist noch nicht angemeldet, siehe Einstellungen → Tresor.'), false
    return new Promise((resolve) => setVaultAsk({ status, resolve }))
  }
  async function vaultCopy(id, what) {
    if (!(await unlockVault())) return
    try {
      await vault.copy(id, what)
      setNotice(what === 'passwort' ? 'Passwort kopiert. Die Zwischenablage wird in 30 Sekunden geleert.' : 'Benutzername kopiert.')
    } catch (e) {
      setError(`Tresor: ${e}`)
    }
  }
  const lockVault = () => vault.lock().catch(() => {}).then(() => setVaultOpen(false))
  setVaultPicker(async () => ((await unlockVault()) ? new Promise((resolve) => setVaultPick({ resolve })) : null))

  // Anzeige "Tresor offen" folgt dem Stand in vault.rs (sperrt sich dort nach Ablauf selbst)
  useEffect(() => {
    if (!vaultOpen) return
    const t = setInterval(() => vault.status().then((s) => s.status !== 'unlocked' && setVaultOpen(false), () => {}), 30_000)
    return () => clearInterval(t)
  }, [vaultOpen])
  // Hinweise verschwinden nach ein paar Sekunden von selbst, mit Knopf (z. B. „Rückgängig“) später und nie,
  // während der Mauszeiger oder der Fokus darauf liegt
  const [holdNotice, setHoldNotice] = useState(false)
  useEffect(() => setHoldNotice(false), [notice])
  useEffect(() => {
    if (!notice || holdNotice) return
    const t = setTimeout(() => setNotice(''), notice.run ? 15_000 : 6000)
    return () => clearTimeout(t)
  }, [notice, holdNotice])
  // Zum Nachlesen, nur im Arbeitsspeicher: Meldungen enthalten Titel und gehören nicht ins Protokoll
  const said = useRef([])
  const keepSaid = (text, isError) => {
    if (text) said.current = [{ at: Date.now(), text, error: isError }, ...said.current].slice(0, 50)
  }
  useEffect(() => keepSaid(typeof notice === 'string' ? notice : notice?.text, false), [notice])
  useEffect(() => keepSaid(error, true), [error])
  const [info, setInfo] = useState(null) // 'kuerzel' | 'meldungen'
  const [hotkeys, setHotkeys] = useState(() => Object.fromEntries(HOTKEYS.map((h) => [h.id, h.fallback])))
  const [hotkeyBusy, setHotkeyBusy] = useState([])
  const hotkeyError = hotkeyBusy.length ? `${hotkeyLabel(hotkeys[hotkeyBusy[0]])} ist belegt. Andere Tasten wählen` : ''
  const hotkeyRun = useRef(null)
  const [secretAsk, setSecretAsk] = useState(null) // Passwort-Warnung bei "Zwischenablage in den Eingang"
  const [searching, setSearching] = useState(false)
  const [meeting, setMeeting] = useState(false)
  const [backup, setBackup] = useState({ busy: false, error: '', dest: '' })
  const [update, setUpdate] = useState({ found: null, busy: false, error: '' })
  const live = useRef(null)
  const dueRules = useRef(null)
  // Seiten, die gerade in eigenen Fenstern offen sind (nur im Hauptfenster gepflegt)
  const [windows, setWindows] = useState(() => new Set())
  const [windowMode, setWindowMode] = useState('ctrl')
  const [pinned, setPinned] = useState(false)
  const pinnedRef = useRef(false)
  const storeWindow = useRef(() => {})
  const flushRef = useRef(null)
  const modifier = useRef(false)
  const openHereRef = useRef(null)

  // Strg beim letzten Klick oder Tastendruck: entscheidet bei "Strg+Klick", ob eine Seite ein eigenes Fenster bekommt
  useEffect(() => {
    const note = (e) => (modifier.current = e.ctrlKey || e.metaKey)
    for (const t of ['pointerdown', 'keydown', 'keyup']) document.addEventListener(t, note, true)
    return () => {
      for (const t of ['pointerdown', 'keydown', 'keyup']) document.removeEventListener(t, note, true)
    }
  }, [])

  // Hauptfenster: Seitenfenster melden sich beim Schließen ab und schicken Links hierher
  // Name unten links: gespeichert, sonst der Windows-Anmeldename; auch in Seitenfenstern, Regeln brauchen „ich“
  useEffect(() => {
    Promise.all([db.getSetting('profil').catch(() => null), homeDir().catch(() => '')]).then(([saved, home]) =>
      setProfile(saved ? JSON.parse(saved) : { name: home.split(/[\\/]/).filter(Boolean).at(-1) ?? '', color: 'petrol' }),
    )
  }, [])

  useEffect(() => {
    if (windowPage) return
    db.getSetting('window-mode').then((m) => m && setWindowMode(m)).catch(() => {})
    // Nach einem Update: war das Fenster vorher offen, wieder zeigen (auch wenn der Neustart mit --hidden kam)
    const after = JSON.parse(localStorage.getItem('nach-update') || 'null')
    localStorage.removeItem('nach-update')
    if (after?.show) {
      const w = getCurrentWindow()
      w.unminimize().then(() => w.show()).then(() => w.setFocus()).catch(() => {})
    }
    // Neuigkeiten einmal nach jedem Update (auch nach einem stillen im Tray: dann beim nächsten Öffnen sichtbar)
    getVersion().then(async (v) => {
      setAppVersion(v)
      const seen = await db.getSetting('neuigkeiten-gesehen').catch(() => null)
      if (after || (seen && seen !== v)) setNews(v)
      if (seen !== v) db.setSetting('neuigkeiten-gesehen', v).catch(() => {})
    }).catch(() => {})
    const offs = [
      listen('window-closed', (e) => setWindows((s) => new Set([...s].filter((id) => id !== e.payload)))),
      listen('open-page', (e) => {
        openHereRef.current?.(e.payload)
        const w = getCurrentWindow()
        w.unminimize().then(() => w.show()).then(() => w.setFocus()).catch(() => {})
      }),
    ]
    return () => offs.forEach((p) => p.then((off) => off()))
  }, [])

  // Seitenfenster: Position, Größe und Pin merken; beim Schließen erst speichern, dann abmelden
  useEffect(() => {
    if (!windowPage) return
    const win = getCurrentWindow()
    const key = windowKey(windowPage)
    let timer
    let closing = false
    const store = async () => {
      if (closing || (await win.isMinimized()) || (await win.isMaximized())) return
      const f = await win.scaleFactor()
      const pos = (await win.outerPosition()).toLogical(f)
      const size = (await win.innerSize()).toLogical(f)
      const geo = { x: Math.round(pos.x), y: Math.round(pos.y), w: Math.round(size.width), h: Math.round(size.height), pin: pinnedRef.current }
      if (!closing) await db.setSetting(key, JSON.stringify(geo))
    }
    storeWindow.current = () => store().catch(() => {})
    db.getSetting(key)
      .then((saved) => {
        pinnedRef.current = !!JSON.parse(saved ?? '{}').pin
        setPinned(pinnedRef.current)
      })
      .catch(() => {})
      .then(storeWindow.current)
    const later = () => (clearTimeout(timer), (timer = setTimeout(storeWindow.current, 400)))
    const offs = [
      win.onMoved(later),
      win.onResized(later),
      win.onCloseRequested(async () => {
        closing = true
        clearTimeout(timer)
        await flushRef.current?.()
        await db.deleteSetting(key).catch(() => {})
        await emitTo('main', 'window-closed', windowPage).catch(() => {})
      }),
    ]
    return () => (clearTimeout(timer), offs.forEach((p) => p.then((off) => off())))
  }, [])

  async function togglePin() {
    const next = !pinnedRef.current
    await getCurrentWindow().setAlwaysOnTop(next)
    pinnedRef.current = next
    setPinned(next)
    storeWindow.current()
  }

  // Im fertigen Programm: gleich nach dem Start nachsehen und eine neue Version ohne Klick installieren (immer die neueste,
  // keine Zwischenstände); unterwegs alle 6 Stunden nur vormerken, dann kommt sie beim nächsten Start. Fehler (offline) still
  useEffect(() => {
    if (!import.meta.env.PROD || windowPage) return
    const look = (now) =>
      findUpdate()
        .then((found) => {
          if (!found) return
          setUpdate((u) => ({ ...u, found, busy: now }))
          if (now) return installUpdate(found)
        })
        .catch((e) => now && setUpdate((u) => ({ ...u, busy: false, error: `Update fehlgeschlagen: ${e}` })))
    const first = setTimeout(() => look(true), 3_000)
    const timer = setInterval(() => look(false), 6 * 3600e3)
    return () => (clearTimeout(first), clearInterval(timer))
  }, [])

  const updates = {
    ...update,
    async check() {
      setUpdate((u) => ({ ...u, busy: true, error: '' }))
      try {
        const found = await findUpdate()
        setUpdate({ found, busy: false, error: '', checked: true })
        return found
      } catch (e) {
        setUpdate({ found: null, busy: false, error: String(e) })
      }
    },
    async install() {
      setUpdate((u) => ({ ...u, busy: true, error: '' }))
      try {
        await installUpdate(update.found)
      } catch (e) {
        setUpdate((u) => ({ ...u, busy: false, error: `Update fehlgeschlagen: ${e}` }))
      }
    },
  }

  // force: "Jetzt sichern"; sonst nur, wenn das Intervall abgelaufen ist
  // OneNote von selbst abgleichen: 20 s nach dem Start, dann im eingestellten Abstand (Einstellung onenote-auto in
  // Minuten, 0 = aus). Still im Hintergrund, nacheinander für jedes verbundene Notizbuch
  useEffect(() => {
    if (windowPage || !nodes) return
    let timer
    const run = async () => {
      const minutes = Number((await db.getSetting('onenote-auto').catch(() => null)) ?? 30)
      if (minutes > 0) {
        for (const nb of (await db.allNodes()).filter((n) => n.kind === 'notebook' && !n.deleted_at && oneNoteLink(n)?.id)) await oneNoteSyncRef.current?.(nb.id, { silent: true })
      }
      timer = setTimeout(run, (minutes > 0 ? minutes : 30) * 60e3)
    }
    timer = setTimeout(run, 20_000)
    return () => clearTimeout(timer)
  }, [nodes !== null])

  const doBackup = useCallback(async (force) => {
    try {
      if (force) setBackup((b) => ({ ...b, busy: true }))
      const dest = force ? await runBackup(await loadBackupSettings()) : await maybeBackup()
      if (dest || force) setBackup({ busy: false, error: '', dest: dest ?? '' })
    } catch (e) {
      setBackup({ busy: false, error: String(e), dest: '' })
    }
  }, [])

  const tree = useMemo(() => buildTree(nodes ?? []), [nodes])
  // Aussehen aus der Datenbank (gilt vor dem Zwischenspeicher dieses PCs)
  useEffect(() => {
    if (!windowPage) loadLook().catch(() => {})
  }, [])
  // Baum nur mit dem aktiven Bereich (Seitenleiste, Suche, Snippets); stabil, solange sich nichts ändert
  const areaTree = useMemo(() => {
    const inArea = (n) => tree.areaOf(n.id) === area
    return { ...tree, alive: new Map([...tree.alive].filter(([, n]) => inArea(n))), roots: tree.roots.filter(inArea) }
  }, [tree, area])

  // Reiter gelöschter Seiten schließen
  useEffect(() => {
    if (!nodes || windowPage) return
    const dead = tabsRef.current.tabs.filter((t) => !VIEWS[t.view] && !tree.alive.has(t.view))
    if (dead.length) changeTabs((s) => dead.reduce((x, t) => T.close(x, t.key), s))
  }, [tree])
  // offene Reiter merken, sie kommen beim nächsten Start wieder
  useEffect(() => {
    if (windowPage || !tabState.tabs.length) return
    const t = setTimeout(() => db.setSetting('reiter', JSON.stringify(T.serialize(tabState))).catch(() => {}), 300)
    return () => clearTimeout(t)
  }, [tabState])
  useEffect(() => {
    db.getSetting('area').then((a) => a && setArea(a)).catch(() => {})
  }, [])

  // Strg+K öffnet die Suche, auch mitten im Editor; Strg+Umschalt+F schaltet den Fokus-Modus
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setFocusMode((f) => !f)
      }
      // Seitenleiste: Strg+Umschalt+L (auf deutscher Tastatur bequemer als Strg+\, das auch geht)
      if ((e.ctrlKey || e.metaKey) && ((e.shiftKey && e.key.toLowerCase() === 'l') || e.key === '\\')) {
        e.preventDefault()
        setLook({ sidebarHidden: !getLook().sidebarHidden })
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearching((s) => !s)
      }
      if (e.key === 'F1' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault()
        setInfo((i) => (i === 'kuerzel' ? null : 'kuerzel'))
      }
      // Strg+Z / Strg+Y (oder Strg+Umschalt+Z) außerhalb von Text: Änderungen an Seiten, Listen und Punkten
      const key = e.key.toLowerCase()
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (key === 'z' || key === 'y') && !e.defaultPrevented && !e.target.closest?.('input, textarea, [contenteditable="true"], .tiptap')) {
        e.preventDefault()
        if (key === 'y' || e.shiftKey) undoKeys.current?.redo()
        else undoKeys.current?.undo()
      }
      // Reiter wie im Browser: Strg+W schließt, Strg+T neu, Strg+Tab / Strg+Umschalt+Tab wechselt
      if (!windowPage && e.ctrlKey && !e.altKey) {
        const k = e.key.toLowerCase()
        if (k === 'w' && !e.shiftKey) (e.preventDefault(), tabKeys.current?.close())
        else if (k === 't' && !e.shiftKey) (e.preventDefault(), tabKeys.current?.add())
        else if (e.key === 'Tab') (e.preventDefault(), tabKeys.current?.cycle(e.shiftKey ? -1 : 1))
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  // Esc beendet den Fokus-Modus, außer jemand anderes hat Esc schon verbraucht (Slash-Menü, Zeichenwerkzeug)
  useEffect(() => {
    if (!focusMode) return
    const onKey = (e) => e.key === 'Escape' && setTimeout(() => !e.defaultPrevented && setFocusMode(false))
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [focusMode])

  // Erinnerungen prüfen: gleich nach dem Laden, dann alle 30 s (live hält den aktuellen Stand)
  const loaded = nodes !== null
  useEffect(() => {
    if (!loaded || windowPage) return
    const run = () => {
      if (live.current) checkReminders(live.current.rows, live.current.dbOf).catch(() => {})
      doBackup(false)
      dueRules.current?.().catch(() => {})
    }
    run()
    const timer = setInterval(run, 30_000)
    return () => clearInterval(timer)
  }, [loaded, doBackup])

  // Im fertigen Programm beim ersten Start Autostart einschalten (so gewünscht); im Testmodus nie
  useEffect(() => {
    if (!import.meta.env.PROD || windowPage) return
    db.getSetting('autostart-init')
      .then((done) => !done && enableAutostart().then(() => db.setSetting('autostart-init', '1')))
      .catch(() => {})
  }, [])

  // Gespeicherte Tastenkürzel binden; belegt ein anderes Programm eins, Hinweis statt Absturz
  async function applyHotkeys(keys) {
    setHotkeys(keys)
    const busy = await bindHotkeys(keys, (id) => hotkeyRun.current?.(id))
    setHotkeyBusy(busy)
    return busy
  }
  useEffect(() => {
    if (windowPage) return
    Promise.all(HOTKEYS.map((h) => db.getSetting(h.setting).catch(() => null))).then((saved) =>
      applyHotkeys(Object.fromEntries(HOTKEYS.map((h, i) => [h.id, saved[i] || h.fallback]))),
    )
    // Tray-Menü: "Zwischenablage in den Eingang"
    const off = listen('clipboard-to-inbox', () => hotkeyRun.current?.('clipboard'))
    return () => off.then((f) => f())
  }, [])
  // Neues Kürzel: bei Belegung bleibt das alte
  async function changeHotkey(id, accel) {
    const before = hotkeys
    if ((await applyHotkeys({ ...before, [id]: accel })).includes(id)) {
      await applyHotkeys(before)
      return false
    }
    await db.setSetting(HOTKEYS.find((h) => h.id === id).setting, accel).catch(fail)
    return true
  }
  const fail = (e) => (note('oberflaeche', e), setError(`Speichern fehlgeschlagen: ${e?.message ?? e}`))
  const [comments, setComments] = useState(() => new Map())
  const [commentLook, setCommentLook] = useState(COMMENT_DEFAULTS)
  const refreshComments = useCallback(() => db.commentSummary().then(setComments).catch(() => {}), [])
  const reload = useCallback(() => (refreshComments(), db.freshNodes().then(setNodes).catch((e) => setError(`Datenbank nicht erreichbar: ${e}`))), [refreshComments])

  useEffect(() => {
    db.getSetting('personen').then((p) => p && setPeopleSaved(JSON.parse(p))).catch(() => {})
    db.getSetting('kommentare').then((v) => v && setCommentLook({ ...COMMENT_DEFAULTS, ...JSON.parse(v) })).catch(() => {})
    refreshComments()
    // Seitenfenster: nur Daten laden; Aufräumen, Beispieldaten und Wiederherstellen macht das Hauptfenster
    const off = listen('nodes-changed', (e) => e.payload?.from !== label && reload())
    if (windowPage) {
      initImages()
        .catch(() => {})
        .then(db.allNodes)
        .then((all) => (setNodes(all), setCurrent(windowPage)))
        .catch((e) => setError(`Datenbank nicht erreichbar: ${e}`))
      return () => off.then((f) => f())
    }
    initImages()
      .then(db.purgeOld)
      .catch(() => {})
      .then(seedLop)
      .then(db.allNodes)
      .then(async (all) => {
        const saved = await db.getSetting('reiter').catch(() => null)
        setNodes(all)
        const pages = all.filter((n) => n.kind === 'page' && !n.deleted_at)
        const last = all.filter((n) => n.opened_at && !n.deleted_at).sort((a, b) => b.opened_at.localeCompare(a.opened_at))[0]
        const start = last ?? pages[0]
        // offene Reiter vom letzten Mal; ohne die (oder bis 0.28 nur Angepinnte) dazu die zuletzt geöffnete Seite
        tabsRef.current = T.restore(saved && JSON.parse(saved), start?.id ?? 'today')
        setTabState(tabsRef.current)
        // Eltern der Startseite aufklappen, damit sie im Baum sichtbar ist
        const byId = new Map(all.map((n) => [n.id, n]))
        const up = []
        for (let n = byId.get(start?.parent_id); n; n = byId.get(n.parent_id)) up.push(n.id)
        setExpanded((s) => new Set([...s, ...up]))
        // Neue Installation: Einrichtung zeigen, bis sie beendet ist (auch wenn Nexora zwischendurch zugeht)
        db.getSetting('einrichtung')
          .then(async (v) => {
            const server = await presetServer(v === 'offen')
            if (v === 'offen') setSetup({ first: true, server })
          })
          .catch(() => {})
        // Text in Bildern und Anhängen erst, wenn die App steht; läuft still im Hintergrund
        setTimeout(indexText, 5000)
        return restoreWindows((id) => !!VIEWS[id] || all.some((n) => n.id === id && !n.deleted_at)).then((ids) => setWindows(new Set(ids)))
      })
      .catch((e) => setError(`Datenbank nicht erreichbar: ${e}`))
    return () => {
      off.then((f) => f())
    }
  }, [reload])

  // Zurück im Fenster: Änderungen von außen (Skripte, zweites Nexora) übernehmen, bevor Altes zurückgeschrieben wird.
  // Eigenes ist da schon gespeichert (Page.jsx sichert bei "blur")
  useEffect(() => {
    addEventListener('focus', reload)
    return () => removeEventListener('focus', reload)
  }, [reload])

  // Änderungen über MCP (Claude u. a.) live zeigen: mcp.rs setzt bei jedem Schreiben das Signal "extern"
  useEffect(() => {
    let seen
    const look = () =>
      db
        .getSetting('extern')
        .then((v) => {
          if (seen !== undefined && v && v !== seen) {
            const s = JSON.parse(v)
            reload()
            dispatchEvent(new CustomEvent('nexora-extern', { detail: s.id }))
            if (!windowPage) setNotice({ text: s.text, label: 'Öffnen', run: () => slashApp.current?.open(s.id) })
          }
          seen = v
        })
        .catch(() => {})
    look()
    const t = setInterval(look, 2000)
    return () => clearInterval(t)
  }, [reload])

  // Verbundene Obsidian-Ordner alle 5 s abgleichen (nur im Hauptfenster); ein Fehler je Ordner wird einmal gemeldet
  useEffect(() => {
    if (windowPage) return
    let busy = false
    const failed = new Map()
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const books = (await db.allNodes()).filter((n) => n.kind === 'notebook' && !n.deleted_at && n.config?.obsidian?.root)
        for (const nb of books) {
          const touched = new Set()
          try {
            const r = await queueVault(() => syncVault(nb.id, vaultApi(touched)))
            failed.delete(nb.id)
            if (r.konflikte) setNotice(`„${nb.title}“: ${r.konflikte} in Nexora und Obsidian geändert, die Obsidian-Fassung liegt als eigene Seite daneben.`)
          } catch (e) {
            const text = `Obsidian-Abgleich „${nb.title}“: ${e.message ?? e}`
            if (failed.get(nb.id) !== text) setError(text)
            failed.set(nb.id, text)
          }
          if (touched.size) {
            reload()
            for (const id of touched) dispatchEvent(new CustomEvent('nexora-extern', { detail: id }))
          }
        }
      } catch {
        // Datenbank gerade nicht erreichbar: nächster Lauf
      } finally {
        busy = false
      }
    }
    const t = setInterval(tick, 5000)
    tick()
    return () => clearInterval(t)
  }, [reload])

  // Team-Notizbücher: Abgeglichenes zeigen, auch in den Seitenfenstern, und sagen, was mit eigenen Änderungen passiert ist
  const [sharing, setSharing] = useState(null)
  const teamSaid = useRef(new Set())
  // Neue Zuweisungen als eine Windows-Meldung; alles andere steht nur im Eingang
  const assigned = useAssigned(!windowPage, (news) => message('Nexora', assignedMessage(news)).catch(() => {}))
  const team = useTeam(!windowPage, (r) => {
    assigned.take(r.me, r.assigned)
    if (r.touched.size || r.added.length || r.removed.length) {
      reload()
      db.nodesChanged()
    }
    // r.texts: nur der Text ist anders, der Baum bleibt, wie er ist. Ihn neu zu laden ließ beim Mitschreiben alles stocken
    if (r.touched.size || r.texts.size) emit('team-touched', [...r.touched, ...r.texts]).catch(() => {})
    if (r.activity) {
      refreshComments()
      emit('team-touched', []).catch(() => {})
    }
    const name = (x) => `„${x.title || 'Ohne Titel'}“`
    const says = [
      ...r.removed.map((x) => [`${x.reason === 'ended' ? `${name(x)} wird nicht mehr geteilt.` : `Du hast keinen Zugriff mehr auf ${name(x)}.`} Die Kopie auf diesem PC wurde entfernt.${x.rescued ? ' Deine nicht übertragenen Änderungen liegen in einem privaten Notizbuch.' : ''}`, x.rescued]),
      ...r.reverted.map((x) => [`${name(x)} darfst du nur lesen. Deine Änderungen liegen in einem privaten Notizbuch.`, x.rescued]),
      ...r.conflicts.map((x) => [`${name(x)} wurde gleichzeitig geändert. Deine Fassung liegt als eigene Seite daneben.`, x.copy]),
      ...r.added.filter((x) => !x.isOwner).map((x) => [`${x.owner} hat ${name(x)} mit dir geteilt.`, x.id]),
    ]
    if (says.length) {
      const id = says.find((s) => s[1])?.[1]
      setNotice({ text: says.slice(0, 3).map((s) => s[0]).join(' ') + (says.length > 3 ? ` Dazu ${says.length - 3} weitere Hinweise.` : ''), ...(id && { label: 'Öffnen', run: () => slashApp.current?.open(id) }) })
    }
    // Jede Störung einmal melden; behoben und wieder da, noch einmal. Sie steht auch unter „Teilen …“
    const now = new Set(r.problems.map((p) => `Team-Abgleich „${p.title || 'Ohne Titel'}“: ${p.message}`))
    const fresh = [...now].find((text) => !teamSaid.current.has(text))
    if (fresh) setError(fresh)
    teamSaid.current = now
  })
  useMembers(!windowPage && team.ready, team.books)
  // Technische Fehler an den Team-Server, wenn ein Admin das eingeschaltet hat. Klappt es nicht, beim nächsten Mal
  useEffect(() => {
    if (windowPage) return
    let running = false
    const send = async () => {
      if (running) return
      running = true
      await sendErrors({ read: () => invoke('log_read'), api: teamServer.api, get: db.getSetting, set: db.setSetting }).catch(() => {})
      running = false
    }
    const first = setTimeout(send, 30_000)
    const timer = setInterval(send, 5 * 60_000)
    return () => (clearTimeout(first), clearInterval(timer))
  }, [])
  // Geöffnet und wirklich zu sehen ist gesehen: ein Punkt im verdeckten Fenster oder im Infobereich zählt nicht
  useEffect(() => {
    const look = () => document.hasFocus() && assigned.see(assigned.list.filter((a) => a.node === current))
    look()
    addEventListener('focus', look)
    return () => removeEventListener('focus', look)
  }, [current, assigned.list, assigned.see])
  // „Beenden“ im Tray-Menü: offene Seiten speichern vorher noch (lib.rs wartet kurz)
  useEffect(() => {
    const off = listen('quit', () => dispatchEvent(new Event('nexora-quit')))
    return () => {
      off.then((f) => f())
    }
  }, [])
  useEffect(() => {
    const off = listen('team-touched', (e) => {
      for (const id of e.payload) dispatchEvent(new CustomEvent('nexora-extern', { detail: id }))
      dispatchEvent(new Event('nexora-activity'))
    })
    return () => {
      off.then((f) => f())
    }
  }, [])

  // Fenstertitel folgt dem Seitentitel
  const windowTitle = windowPage && nodes ? (VIEWS[windowPage]?.[0] ?? nodes.find((n) => n.id === windowPage)?.title ?? null) : null
  useEffect(() => {
    if (windowTitle !== null) getCurrentWindow().setTitle(`${windowTitle || 'Ohne Titel'} – Nexora`).catch(() => {})
  }, [windowTitle])

  // Links nie im App-Fenster öffnen, sondern im Standardbrowser; im Editor nur mit Strg+Klick
  useEffect(() => {
    const onClick = (e) => {
      const a = e.target.closest?.('a[href]')
      if (!a) return
      e.preventDefault()
      const inEditor = a.closest('.tiptap')
      if (inEditor && !(e.ctrlKey || e.metaKey)) return
      if (/^(https?:|mailto:)/i.test(a.getAttribute('href'))) openUrl(a.href).catch((err) => setError(String(err)))
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('expanded', JSON.stringify([...expanded]))
    } catch {}
  }, [expanded])

  const patch = useCallback((id, fields) => setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, ...fields } : n))), [])

  const pathOf = useCallback((id) => {
    const out = []
    for (let n = tree.alive.get(id); n; n = tree.alive.get(n.parent_id)) out.unshift(n)
    return out
  }, [tree])

  const dbOf = (row) => tree.alive.get(row.parent_id) ?? null
  const saved = useRef(new Map())
  useEffect(() => saved.current.clear(), [nodes])
  const group = useRef(null) // offene Gruppe von saveMany

  // Team-Notizbuch, in dem der Eintrag liegt
  const teamBook = useCallback((id) => team.books.get(pathOf(id)[0]?.id), [team.books, pathOf])
  // In Team-Listen zählt für Heute, Erinnerungen und Outlook nur, was mir zugewiesen oder noch frei ist
  const forMe = useCallback((row) => {
    const book = team.books.size ? teamBook(row.id) : null
    return !book || isMine(row.props, { id: book.user_id, names: [profile.name, assigned.me?.name] })
  }, [team.books, teamBook, profile.name, assigned.me?.name])

  // Outlook abgleichen: Fälligkeiten in den eigenen Kalender, Termine lesen. Nur das Hauptfenster
  const outlookSync = useCallback(async () => {
    const { push, read } = outlookOpts.current
    if (windowPage || outlookRunning.current || !(push || read) || !live.current) return
    outlookRunning.current = true
    setOutlook((o) => ({ ...o, busy: true, error: '' }))
    try {
      const parts = []
      if (push) {
        const r = await pushDue(live.current.work, live.current.dbOf)
        parts.push(`${r.neu} neu, ${r.geaendert} geändert, ${r.entfernt} entfernt`)
        if (r.fehler?.length) throw new Error(r.fehler.join('; '))
      }
      if (read) {
        const list = await readEvents()
        setEvents(list)
        parts.push(`${list.length} Termine gelesen`)
      }
      const at = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
      setOutlook((o) => ({ ...o, busy: false, last: `${at} Uhr: ${parts.join(', ')}` }))
      return { text: parts.join(', ') }
    } catch (e) {
      setOutlook((o) => ({ ...o, busy: false, error: String(e.message ?? e) }))
      return { error: String(e.message ?? e) }
    } finally {
      outlookRunning.current = false
    }
  }, [])

  useEffect(() => {
    if (windowPage) return
    Promise.all([db.getSetting('outlook-push'), db.getSetting('outlook-read')])
      .then(([push, read]) => setOutlook((o) => ({ ...o, push: push === '1', read: read === '1' })))
      .catch(() => {})
  }, [])
  // Alle 15 Minuten, und 10 s nachdem sich eine Fälligkeit geändert hat (oder nach dem Einschalten)
  const dueSignature = useMemo(
    () => (outlook.push ? hash(JSON.stringify([...desiredEvents([...tree.alive.values()].filter((n) => n.kind === 'row' && tree.areaOf(n.id) !== 'privat' && forMe(n)), (r) => tree.alive.get(r.parent_id) ?? null)])) : ''),
    [tree, outlook.push, forMe],
  )
  useEffect(() => {
    if (windowPage) return
    if (!outlook.push && !outlook.read) return setEvents([])
    const soon = setTimeout(outlookSync, 10_000)
    return () => clearTimeout(soon)
  }, [dueSignature, outlook.push, outlook.read, outlookSync])
  useEffect(() => {
    if (!outlook.push && !outlook.read) return
    const every = setInterval(outlookSync, 15 * 60e3)
    return () => clearInterval(every)
  }, [outlook.push, outlook.read, outlookSync])
  // Eigene Fenster (Heute, Kalender …) bekommen Termine und Bereich vom Hauptfenster; beim Start fragen sie nach
  const eventsRef = useRef(events)
  eventsRef.current = events
  useEffect(() => {
    const offs = windowPage
      ? [listen('termine', (e) => setEvents(e.payload)), listen('bereich', (e) => setArea(e.payload))]
      : [listen('termine-bitte', () => emit('termine', eventsRef.current).catch(() => {}))]
    if (windowPage) Promise.all(offs).then(() => emitTo('main', 'termine-bitte')).catch(() => {})
    return () => offs.forEach((p) => p.then((off) => off()))
  }, [])
  useEffect(() => {
    if (!windowPage) emit('termine', events).catch(() => {})
  }, [events])
  // Aufgaben (zeitgesteuert): Aktualisieren nutzt die vorhandenen Abläufe, Fehler kommen als Ausnahme zurück in den Verlauf
  const [mainBump, setMainBump] = useState(0) // Neuaufbau der offenen Seite, wenn eine Aufgabe sie neu geschrieben hat
  const jobState = useJobs(loaded && !windowPage, {
    async outlook() {
      const r = await outlookSync()
      if (!r) throw new Error('Unter Einstellungen → Outlook ist nichts eingeschaltet, oder der Abgleich läuft gerade.')
      if (r.error) throw new Error(r.error)
      return r.text
    },
    async onenote(which) {
      const linked = [...tree.alive.values()].filter((n) => n.kind === 'notebook' && oneNoteLink(n)?.id)
      const books = which && which !== 'alle' ? linked.filter((n) => n.id === which) : linked
      if (!books.length) throw new Error('Kein verbundenes OneNote-Notizbuch gefunden.')
      const texts = []
      for (const nb of books) {
        const r = await oneNoteSyncRef.current(nb.id, { silent: true })
        if (!r) throw new Error('Es läuft gerade schon ein OneNote-Abgleich.')
        if (r.error) throw new Error(`${nb.title}: ${r.error}`)
        texts.push(`${nb.title}: ${r.text}`)
      }
      return texts.join('; ')
    },
    async backup() {
      const s = await loadBackupSettings()
      if (!s.dir) throw new Error('Kein Sicherungsordner eingestellt (Einstellungen → Sicherung).')
      const dest = await runBackup(s)
      if (!dest) throw new Error('Es läuft gerade schon eine Sicherung.')
      setBackup({ busy: false, error: '', dest })
      return `Gesichert nach ${dest}`
    },
    alive: (id) => tree.alive.has(id),
    reload,
    pageWritten: (id) => id === current && setMainBump((k) => k + 1),
  })

  function setOutlookOption(key, on) {
    setOutlook((o) => ({ ...o, [key]: on }))
    db.setSetting(`outlook-${key}`, on ? '1' : '0').catch(fail)
  }

  // replay: Rückgängig/Wiederholen; dann kein neuer Schritt und keine Folgen (nächster Termin, Tagebuch)
  // Was hier nicht geht, gleich sagen statt es erst anzuzeigen; die Datenbank (db.js) und der Server prüfen das Recht auch
  function teamDenies(id, fields) {
    const keys = Object.keys(fields)
    const book = team.books.get(id)
    const own = keys.every((k) => ['favorite', 'area'].includes(k) || (book && (k === 'sort' || (k === 'parent_id' && !fields.parent_id))))
    const readOnly = [!own && id, fields.parent_id].map((x) => x && teamBook(x)).find((b) => b?.level === 'read')
    const text = readOnly
      ? `„${readOnly.title || 'Ohne Titel'}“ ist für dich nur zum Lesen freigegeben.`
      : book && !book.problem && fields.deleted_at
        ? book.is_owner ? 'Dieses Notizbuch ist geteilt. Beende zuerst das Teilen: Rechtsklick auf das Notizbuch, „Teilen …“.' : `${book.owner || 'Jemand'} teilt dieses Notizbuch mit dir. Löschen kann es nur der Inhaber.`
        : book && fields.area === 'privat' ? 'Geteilte Notizbücher bleiben im Bereich Arbeit.' : ''
    if (text) setNotice(text)
    return !!text
  }

  // In Team-Listen gehört zum Namen auch das Konto. row: der Punkt, wie er bisher ist
  function linkPeople(props, row, parentId = row?.parent_id) {
    const book = parentId && teamBook(parentId)
    return book ? withIds(props, row && teamBook(row.id)?.id === book.id ? row.props : null, membersOf(book.id)) : props
  }

  function save(id, fields, { replay = false } = {}) {
    if (teamDenies(id, fields)) return false
    const node = tree.alive.get(id) ?? nodes.find((n) => n.id === id) // auch Gelöschte (Wiederherstellen)
    // vor dem Merken für Strg+Z: Änderung und Regeln sind ein Schritt, der Verlauf zeigt beides
    if (node?.kind === 'row' && fields.props && !replay) {
      const list = dbOf(node)
      if (list?.config?.rules?.length) {
        const { props, fired } = applyRules(list.config.rules, fieldsOf(list), node.props ?? {}, fields.props, ruleContext())
        announce(node, list, fired)
        if (fired.length) fields = { ...fields, props }
      }
    }
    if (node?.kind === 'row' && fields.props && !replay) fields = { ...fields, props: linkPeople(fields.props, node, fields.parent_id) }
    if (node) logNode(node, fields)
    if (node && !replay) remember(node, fields)
    if (node?.kind === 'row' && fields.props) {
      logChanges(node, fields.props)
      if (!replay) {
        const next = repeatIfDone(node, fields.props)
        group.current?.wait.push(next)
        const fs = fieldsOf(dbOf(node))
        if (!isDone(node, fs) && isDone({ props: fields.props }, fs)) db.journal('erledigt', id, node.title).catch(() => {})
      }
    }
    patch(id, { ...fields, updated_at: new Date().toISOString() })
    // Stand davor samt eigener Änderungen, die noch nicht in der Ansicht sind: sonst fiele A → B → A kurz
    // hintereinander als „nichts geändert“ weg, und B bliebe gespeichert
    const base = node && { ...node, ...saved.current.get(id) }
    saved.current.set(id, { ...saved.current.get(id), ...fields })
    // Nicht gespeichert: zeigen, was wirklich gilt. Sonst zählte derselbe Wert beim nächsten Versuch als unverändert
    db.update(id, fields, base).catch((e) => (fail(e), reload()))
  }

  const ruleContext = () => ({ now: new Date(), me: profile.name })
  // Im Verlauf des Punkts steht, welche Regel gegriffen hat; Meldungen gehen an Windows
  function announce(row, list, fired) {
    const fs = fieldsOf(list)
    for (const { rule, messages, reverted } of fired) {
      db.addActivity(row.id, 'change', `Regel${reverted ? ' zurückgenommen' : ''}: ${ruleTitle(rule, fs)}`).catch(() => {})
      for (const text of messages) {
        const say = [rule.name?.trim() || list.title || 'Nexora', [text, row.title || 'Ohne Titel'].filter(Boolean).join('\n')]
        if (group.current) group.current.messages.push(say)
        else message(...say).catch(() => {})
      }
    }
  }
  // Neue Punkte einer Liste: Regeln „Neuer Punkt“; Anlegen, Zuteilen und Übernehmen aus einer Checkliste laufen hier durch
  const createdProps = (list, props) => (list.config?.rules?.length ? applyCreated(list.config.rules, fieldsOf(list), props, ruleContext()) : { props, fired: [] })

  // Termine: je Regel, Punkt und Datum einmal. Läuft im Hintergrund und zählt darum nicht als Schritt für Strg+Z
  dueRules.current = async () => {
    const lists = [...tree.alive.values()].filter((n) => n.kind === 'database' && n.config?.rules?.some((r) => r.enabled && r.when.type === 'due'))
    if (!lists.length) return
    const seen = new Set(JSON.parse((await db.getSetting('regeln-gelaufen')) || '[]'))
    let ran = false
    for (const list of lists) {
      const fs = fieldsOf(list)
      const texts = new Map() // Regel → Titel der Punkte, damit viele Punkte nicht viele Meldungen ergeben
      for (const hit of dueChanges(list.config.rules, fs, tree.rows(list.id), seen, ruleContext())) {
        if (JSON.stringify(hit.props) !== JSON.stringify(hit.row.props ?? {})) save(hit.row.id, { props: linkPeople(hit.props, hit.row) }, { replay: true })
        for (const { rule, messages } of hit.fired) {
          db.addActivity(hit.row.id, 'change', `Regel: ${ruleTitle(rule, fs)}`).catch(() => {})
          if (messages.length) texts.set(rule, { text: messages.find(Boolean) ?? '', rows: [...(texts.get(rule)?.rows ?? []), hit.row.title || 'Ohne Titel'] })
        }
        hit.keys.forEach((k) => seen.add(k))
        ran = true
      }
      for (const [rule, { text, rows }] of texts) {
        const shown = rows.slice(0, 3).join(', ') + (rows.length > 3 ? ` und ${rows.length - 3} weitere` : '')
        message(rule.name?.trim() || list.title || 'Nexora', [text, shown].filter(Boolean).join('\n')).catch(() => {})
      }
    }
    if (ran) await db.setSetting('regeln-gelaufen', JSON.stringify(pruneSeen([...seen], new Date())))
  }

  // Wiederkehrender Punkt wird erledigt: nächsten Termin als neuen Punkt anlegen.
  // Fällig, Beginn und Wiedervorlage rücken um denselben Abstand weiter, der Inhalt wird übernommen.
  async function repeatIfDone(row, props) {
    const fs = fieldsOf(dbOf(row))
    if (!props.repeat || isDone(row, fs) || !isDone({ props }, fs)) return
    const base = dayOf(props.due) ?? today()
    const next = nextDate(base, props.repeat)
    const delta = daysBetween(base, next)
    const copy = { ...props, due: props.due ? shiftDate(props.due, delta) : next }
    for (const k of ['start', 'followup']) if (copy[k]) copy[k] = shiftDate(copy[k], delta)
    const sf = statusField(fs)
    if (sf) copy[sf.id] = sf.options.find((o) => !o.done)?.id ?? null
    delete copy.nr
    const created = await addRow(row.parent_id, row.title, copy)
    if (!created) return
    await db.update(created.id, { body: await db.loadBody(row.id) }).catch(() => {})
    db.addActivity(row.id, 'change', `Wiederholung: nächster Termin ${formatDate(copy.due)} angelegt`).catch(() => {})
    if (!group.current) setNotice(`Nächster Termin angelegt: ${formatDate(copy.due)}`)
    return true
  }

  // Verlauf je Punkt: jede geänderte Eigenschaft als "Status: Offen → Wartet"
  // Rückgängig: jede Änderung über save() merkt sich den Stand davor. Was im selben Augenblick passiert (erledigt
  // und nächster Termin, Wiederherstellen samt Eltern), ist ein Schritt; dasselbe Feld kurz hintereinander auch.
  // Text gehört nicht dazu, der hat das Rückgängig des Editors
  const UNDOABLE = ['title', 'icon', 'color', 'cover', 'locked', 'template', 'props', 'config', 'favorite', 'parent_id', 'sort', 'deleted_at', 'area']
  function stepLabel(node, fields) {
    const name = `„${node.title || 'Ohne Titel'}“`
    if ('deleted_at' in fields) return fields.deleted_at ? `${name} gelöscht` : `${name} wiederhergestellt`
    if ('title' in fields) return `Umbenannt in „${fields.title || 'Ohne Titel'}“`
    if ('parent_id' in fields || 'sort' in fields) return `${name} verschoben`
    if ('props' in fields) return `Felder von ${name}`
    if ('config' in fields) return `Einstellungen von ${name}`
    return `${name} geändert`
  }
  function remember(node, fields, { before, label } = {}) {
    const keys = Object.keys(fields).filter((k) => UNDOABLE.includes(k))
    if (!keys.length) return
    const entry = { id: node.id, before: before ?? Object.fromEntries(keys.map((k) => [k, node[k] ?? null])), after: Object.fromEntries(keys.map((k) => [k, fields[k] ?? null])) }
    const h = history.current
    const g = group.current
    if (g) {
      if (!g.step) {
        g.step = { entries: [], label: g.label, at: Date.now() }
        h.done.push(g.step)
        if (h.done.length > 100) h.done.shift()
      }
      g.step.entries.push(entry)
      h.undone = []
      return
    }
    const t = tick.current
    const last = h.done.at(-1)
    const same = last?.entries.length === 1 && last.entries[0].id === entry.id && Object.keys(last.entries[0].after).join() === keys.join() && Date.now() - last.at < 2000
    if (last && last.tick === t.n) last.entries.push(entry)
    else if (same) (last.entries[0].after = entry.after), (last.at = Date.now())
    else {
      h.done.push({ entries: [entry], label: label ?? stepLabel(node, fields), at: Date.now(), tick: t.n })
      if (h.done.length > 100) h.done.shift()
    }
    h.undone = []
    if (!t.armed) (t.armed = true), setTimeout(() => ((t.n += 1), (t.armed = false)))
  }
  // Mehrere Punkte zusammen ändern: jeder läuft wie einzeln durch save() (Rechte, Regeln, Zuweisungen, Verlauf).
  // Für Strg+Z ist alles ein Schritt, auch die nächsten Termine wiederkehrender Punkte, die etwas später entstehen
  // changes: [{ id, fields }]; gibt die Zahl der geänderten Punkte zurück
  async function saveMany(changes, label) {
    if (group.current || !changes.length) return 0
    const g = (group.current = { label, wait: [], messages: [], step: null })
    let done = 0
    let made = 0
    try {
      for (const { id, fields } of changes) {
        if (save(id, fields) === false) break // keine Rechte: der Hinweis steht schon da
        done++
      }
      made = (await Promise.allSettled(g.wait)).filter((r) => r.value).length
    } finally {
      group.current = null
    }
    // Eine Windows-Meldung für alle, statt eine je Punkt
    const say = oneMessage(g.messages)
    if (say) message(...say).catch(() => {})
    if (done) setNotice({ text: `${label}.${made ? ` ${made === 1 ? 'Ein nächster Termin' : `${made} nächste Termine`} angelegt.` : ''}`, label: 'Rückgängig', run: () => undoKeys.current.undo() })
    return done
  }
  // neu angelegt: rückgängig = in den Papierkorb
  const rememberNew = (node) => remember(node, { deleted_at: null }, { before: { deleted_at: new Date().toISOString() }, label: `„${node.title || 'Ohne Titel'}“ angelegt` })
  function undo() {
    const step = history.current.done.pop()
    if (!step) return setNotice('Nichts mehr rückgängig zu machen.')
    for (const e of [...step.entries].reverse()) save(e.id, e.before, { replay: true })
    history.current.undone.push(step)
    setNotice({ text: `Rückgängig: ${step.label}`, label: 'Wiederholen', run: () => undoKeys.current.redo() })
  }
  function redo() {
    const step = history.current.undone.pop()
    if (!step) return setNotice('Nichts zum Wiederholen.')
    for (const e of step.entries) save(e.id, e.after, { replay: true })
    history.current.done.push(step)
    setNotice({ text: `Wiederholt: ${step.label}`, label: 'Rückgängig', run: () => undoKeys.current.undo() })
  }
  undoKeys.current = { undo, redo }

  // Verlauf der Seite (Uhr-Knopf): was sich außer Text und Feldern ändert
  const where = (id) => (id ? pathOf(id).map((p) => p.title || 'Ohne Titel').join(' / ') : 'Eingang')
  function logNode(node, fields) {
    const say = (text, merge) => db.addChange(node.id, text, merge).catch(() => {})
    const changed = (k) => k in fields && (fields[k] ?? null) !== (node[k] ?? null)
    if (changed('title')) db.renamed(node.id, node.title, fields.title).catch(() => {})
    if (changed('parent_id')) say(`Verschoben: ${where(node.parent_id)} → ${where(fields.parent_id)}`)
    if (changed('locked') && !!fields.locked !== !!node.locked) say(fields.locked ? 'Gesperrt' : 'Entsperrt')
    if (changed('template') && !!fields.template !== !!node.template) say(fields.template ? 'Als Vorlage markiert' : 'Keine Vorlage mehr')
    if (changed('icon')) say(fields.icon ? `Symbol: ${fields.icon}` : 'Symbol entfernt')
    if (changed('cover')) say(fields.cover ? 'Titelbild gesetzt' : 'Titelbild entfernt')
    if (changed('area')) say(`Bereich: ${node.area === 'privat' ? 'Privat' : 'Arbeit'} → ${fields.area === 'privat' ? 'Privat' : 'Arbeit'}`)
    if (changed('deleted_at') && !!fields.deleted_at !== !!node.deleted_at) say(fields.deleted_at ? 'In den Papierkorb gelegt' : 'Wiederhergestellt')
    if ('config' in fields && node.kind === 'database' && JSON.stringify(fields.config) !== JSON.stringify(node.config)) say('Listen-Einstellungen geändert', { key: 'Listen-Einstellungen', join: (last) => last })
  }
  function logChanges(row, props) {
    for (const f of fieldsOf(dbOf(row))) {
      const [before, after] = [row.props?.[f.id] ?? null, props[f.id] ?? null]
      if (f.type === 'nr' || JSON.stringify(before) === JSON.stringify(after)) continue
      db.addActivity(row.id, 'change', `${f.name}: ${describe(f, before)} → ${describe(f, after)}`).catch(() => {})
    }
  }

  // Fehlende Tag-Optionen in der Liste ergänzen, damit sie Farbe und Auswahl bekommen
  function withTags(list, tags = []) {
    const tf = list.config.fields.find((f) => f.type === 'multi' && f.id === 'tags')
    const missing = tf ? tags.filter((t) => !tf.options.some((o) => o.id === t)) : []
    if (!missing.length) return list.config
    return { ...list.config, fields: list.config.fields.map((f) => (f === tf ? { ...f, options: [...f.options, ...missing.map((t) => ({ id: t, name: t, color: 'grau' }))] } : f)) }
  }

  // Nummern reservieren; in der Ansicht nur nachziehen, gespeichert ist der Zähler damit schon
  async function takeNumbers(list, count = 1) {
    const first = await db.reserveNumbers(list.id, count)
    setNodes((ns) => ns.map((n) => (n.id === list.id ? { ...n, config: { ...n.config, nextNr: Math.max(n.config.nextNr ?? 1, first + count) } } : n)))
    return first
  }

  // Ersten Status, Nummer und neue Tags ergänzen
  async function numbered(list, props) {
    const config = withTags(list, props.tags)
    const sf = statusField(config.fields)
    const next = { ...(sf && !props[sf.id] ? { [sf.id]: sf.options[0]?.id } : {}), ...props }
    if (config !== list.config) save(list.id, { config })
    if (config.fields.some((f) => f.type === 'nr') && !next.nr) next.nr = await takeNumbers(list)
    return next
  }

  async function addRow(parentId, title, props = {}, open = false) {
    try {
      const list = parentId ? tree.alive.get(parentId) : null
      const rules = list ? createdProps(list, await numbered(list, props)) : { props: { status: 'offen', ...props }, fired: [] }
      const node = await db.create('row', parentId, title, { props: linkPeople(rules.props, null, parentId), area: parentId ? null : areaValue })
      setNodes((ns) => [...ns, node])
      if (list) announce(node, list, rules.fired)
      rememberNew(node)
      db.journal('angelegt', node.id, title).catch(() => {})
      if (open) actions.open(node.id), setFresh(node.id)
      return node
    } catch (e) {
      fail(e)
    }
  }

  // Nachhaken: Mail-Entwurf im installierten Outlook; Nexora sendet nie selbst
  async function followUp(row) {
    try {
      await invoke('outlook_draft', followUpMail(row, dbOf(row)))
      db.addActivity(row.id, 'change', 'Nachgehakt per Mail-Entwurf').catch(() => {})
      db.journal('nachgehakt', row.id, row.title).catch(() => {})
      setNotice('Mail-Entwurf in Outlook geöffnet.')
    } catch (e) {
      setError(`Outlook: ${e}`)
    }
  }

  // Meldung im Fenster, oder als Windows-Meldung, wenn Nexora gerade im Hintergrund ist
  async function tell(text) {
    setNotice(text)
    if (document.hasFocus()) return
    if (await isPermissionGranted().catch(() => false)) sendNotification({ title: 'Nexora', body: text })
  }

  // Zwischenablage in den Eingang: Text wird ein Punkt (erste Zeile Titel), ein Bild ein Punkt mit Bild
  async function clipboardToInbox() {
    try {
      const clip = await invoke('clipboard_read')
      let text = clip.text?.trim()
      if (text) {
        const spans = secretSpans(text)
        if (spans.length) {
          const w = getCurrentWindow()
          await w.unminimize().then(() => w.show()).then(() => w.setFocus()).catch(() => {})
          const choice = await new Promise((resolve) => setSecretAsk({ text, spans, resolve }))
          if (!choice) return
          if (choice === 'masked') text = maskSecrets(text, spans)
        }
        const [first, ...rest] = text.split(/\r?\n/)
        const title = first.trim().slice(0, 120) || 'Aus der Zwischenablage'
        const more = (first.trim().length > 120 ? text : rest.join('\n')).trim()
        const row = await addRow(null, title, {})
        if (row && more) await db.update(row.id, { body: more })
        return tell(`Im Eingang: ${title}`)
      }
      if (clip.bmp) {
        const src = await saveImageBytes(await bmpToPng(clip.bmp), 'png')
        const title = `Bild aus der Zwischenablage, ${new Date().toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
        const row = await addRow(null, title, {})
        if (row) await db.update(row.id, { body: `![](${src})` })
        return tell(`Im Eingang: ${title}`)
      }
      tell('Die Zwischenablage ist leer.')
    } catch (e) {
      setError(`Zwischenablage: ${e}`)
    }
  }
  hotkeyRun.current = (id) => (id === 'capture' ? invoke('toggle_capture') : id === 'clipboard' ? clipboardToInbox() : invoke('toggle_picker'))

  // Wochenrückblick als Seite ablegen
  async function savePage(parentId, title, body) {
    try {
      const node = await db.create('page', parentId, title)
      await db.update(node.id, { body })
      setNodes((ns) => [...ns, node])
      db.journal('angelegt', node.id, title).catch(() => {})
      actions.openHere(node.id)
    } catch (e) {
      fail(e)
    }
  }

  // Offene Checkpunkte einer Seite als LOP-Punkte anlegen; Kurzsyntax gilt relativ zum Stichtag
  async function rowsFromChecklist(pageId, listId, day) {
    const list = tree.alive.get(listId)
    const items = [...(await db.loadBody(pageId)).matchAll(/^\s*- \[ \] (.+)$/gm)].map((m) => m[1].trim())
    const [y, m, d] = day.split('-').map(Number)
    const parsed = items.map((text) => parseQuick(text, new Date(y, m - 1, d)))
    // Nummern und Tags einmal für alle vergeben, nicht je Punkt (der Zustand wäre zwischendurch veraltet)
    const config = withTags(list, parsed.flatMap((p) => p.props.tags ?? []))
    if (config !== list.config) save(listId, { config })
    const sf = statusField(config.fields)
    const first = parsed.length && config.fields.some((f) => f.type === 'nr') ? await takeNumbers(list, parsed.length) : null
    const created = []
    for (const [i, { title, props }] of parsed.entries()) {
      const full = { ...(sf ? { [sf.id]: sf.options[0]?.id } : {}), ...props, ...(first != null ? { nr: first + i } : {}) }
      const rules = createdProps(list, full)
      const row = await db.create('row', listId, title || items[i], { props: linkPeople(rules.props, null, listId) })
      announce(row, list, rules.fired)
      created.push(row)
    }
    setNodes((ns) => [...ns, ...created])
    return created.length
  }

  // Neue Seite aus einer Vorlage; {{Datum}} in Titel und Inhalt wird durch das heutige Datum ersetzt
  async function fromTemplate(templateId, parentId) {
    try {
      const t = tree.alive.get(templateId)
      const date = new Date().toLocaleDateString('de-DE')
      const sub = (s) => (s ?? '').replaceAll('{{Datum}}', date)
      const node = await db.create('page', parentId, sub(t.title))
      const extra = { body: sub(await db.loadBody(templateId)), icon: t.icon ?? null, cover: t.cover ?? null }
      await db.update(node.id, extra)
      setNodes((ns) => [...ns, { ...node, icon: extra.icon, cover: extra.cover }])
      db.journal('angelegt', node.id, node.title).catch(() => {})
      setExpanded((s) => new Set([...s, parentId]))
      setCurrent(node.id)
    } catch (e) {
      fail(e)
    }
  }

  // Textdateien als Seiten übernehmen: aus dem Explorer gezogen (File) oder per Dateidialog
  async function importFiles(parentId, dropped) {
    try {
      let items
      if (dropped) {
        const texts = dropped.filter((f) => /\.(txt|md|markdown|log)$/i.test(f.name))
        if (!texts.length) return setError('Importieren lassen sich .txt, .md und .log')
        items = await Promise.all(texts.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })))
      } else {
        const picked = await openDialog({ multiple: true, title: 'Textdateien importieren', filters: [{ name: 'Text', extensions: ['txt', 'md', 'markdown', 'log'] }] })
        if (!picked) return
        items = await Promise.all([picked].flat().map(async (p) => ({ name: p.split(/[\\/]/).pop(), bytes: new Uint8Array(await invoke('read_text_file', { path: p })) })))
      }
      const created = []
      for (const it of items) {
        const { title, body } = importedPage(it.name, decodeText(it.bytes))
        const node = await db.create('page', parentId, title)
        await db.update(node.id, { body })
        created.push(node)
      }
      setNodes((ns) => [...ns, ...created])
      setExpanded((s) => new Set([...s, parentId]))
      if (created.length === 1) setCurrent(created[0].id)
      setNotice(`${created.length} ${created.length === 1 ? 'Seite' : 'Seiten'} importiert`)
    } catch (e) {
      fail(e)
    }
  }

  // Markdown-Export: Baum ab `ids` (oder alles) in einen gewählten Ordner, mit Bildern und Anhängen.
  // style 'obsidian' schreibt Wikilinks und YAML-Kopf, 'notion' ein Zip mit CSV je Liste (Notion: Importieren → Text & Markdown)
  async function exportTree(ids, all, style = 'markdown') {
    try {
      const target =
        style === 'notion'
          ? await saveDialog({ title: 'Für Notion exportieren', defaultPath: `${safeName(tree.alive.get(ids[0])?.title)}.zip`, filters: [{ name: 'Zip', extensions: ['zip'] }] })
          : await openDialog({ directory: true, title: style === 'obsidian' ? 'Ordner für Obsidian wählen (z. B. im Vault)' : 'Ordner für den Export wählen' })
      if (!target) return
      const bodies = new Map()
      const walk = async (id) => {
        const n = tree.alive.get(id)
        if (['page', 'row'].includes(n.kind)) bodies.set(id, await db.loadBody(id))
        for (const k of [...tree.children(id), ...tree.rows(id)]) await walk(k.id)
      }
      for (const id of ids) await walk(id)
      const out = buildExport(ids, { get: (x) => tree.alive.get(x), children: tree.children, rows: tree.rows, body: (x) => bodies.get(x) ?? '' }, style)
      // "Alles" landet in einem eigenen Unterordner mit Datum
      const prefix = all ? `Nexora-Export ${today()}/` : ''
      const files = out.files.map((f) => ({ ...f, path: prefix + f.path }))
      const copies = out.copies.map((c) => ({ ...c, to: prefix + c.to }))
      const n = await invoke(style === 'notion' ? 'export_zip' : 'export_files', { target, files, copies })
      setNotice(`${n} Seiten exportiert nach ${target}${all ? `\\${prefix.slice(0, -1)}` : ''}`)
    } catch (e) {
      fail(e)
    }
  }

  // Notizbuch als Nexora-Datei (verlustfrei, mit Bildern und Anhängen)
  async function exportNexora(id) {
    try {
      const root = tree.alive.get(id)
      const target = await saveDialog({ title: 'Notizbuch als Nexora-Datei speichern', defaultPath: `${safeName(root.title)}.nexora`, filters: [{ name: 'Nexora-Notizbuch', extensions: ['nexora'] }] })
      if (!target) return
      const kids = (x) => [...tree.children(x), ...tree.rows(x)]
      const bodies = new Map()
      const activity = new Map()
      const walk = async (x) => {
        bodies.set(x, await db.loadBody(x))
        if (tree.alive.get(x).kind === 'row') activity.set(x, await db.activity(x))
        for (const k of kids(x)) await walk(k.id)
      }
      await walk(id)
      const { json, files } = packNotebook(id, { get: (x) => tree.alive.get(x), kids, body: (x) => bodies.get(x), activity: (x) => activity.get(x) ?? [] })
      const copied = await invoke('export_nexora', { target, json: JSON.stringify(json), files })
      setNotice(`„${root.title || 'Ohne Titel'}“ gespeichert: ${json.nodes.length} Einträge, ${copied} Bilder und Anhänge.`)
    } catch (e) {
      setError(`Export: ${e.message ?? e}`)
    }
  }

  async function importNexora() {
    try {
      const source = await openDialog({ title: 'Nexora-Datei importieren', filters: [{ name: 'Nexora-Notizbuch', extensions: ['nexora'] }] })
      if (!source) return
      const { nodes: list, activity } = unpackNotebook(JSON.parse(await invoke('import_nexora', { source })), () => crypto.randomUUID())
      const book = await addNotebook(list, activity)
      setNotice(`„${book.title}“ importiert: ${list.length} Einträge.`)
    } catch (e) {
      setError(`Import: ${e.message ?? e}`)
    }
  }

  // Importiertes Notizbuch (Eltern vor Kindern) eintragen und öffnen
  async function addNotebook(list, activity = []) {
    const [book] = list
    // Gleichnamiges Notizbuch bleibt unberührt, die Kopie bekommt einen Zusatz; sie landet im aktiven Bereich
    const taken = new Set([...tree.alive.values()].filter((n) => n.kind === 'notebook').map((n) => n.title))
    const base = book.title
    for (let i = 1; taken.has(book.title); i++) book.title = `${base} (Import${i > 1 ? ` ${i}` : ''})`
    book.area = areaValue
    book.sort = (tree.roots.at(-1)?.sort ?? 0) + 1000
    for (const n of list) await db.insertNode(n)
    for (const a of activity) await db.insertActivity(a)
    db.nodesChanged()
    setNodes(await db.allNodes())
    actions.openHere(book.id)
    return book
  }

  // Obsidian-Vault (Ordner) oder Notion-Export (Zip „Markdown & CSV“) als neues Notizbuch
  // Obsidian-Ordner verbinden: ohne id als neues Notizbuch aus dem Ordner, mit id ein Notizbuch in einen leeren Ordner.
  // Danach gleicht der Zeitplan alle 5 s ab (siehe oben)
  async function connectVault(id) {
    try {
      const root = await openDialog({ directory: true, title: id ? 'Leeren Ordner wählen (z. B. für einen neuen Obsidian-Vault)' : 'Obsidian-Vault (Ordner) wählen' })
      if (!root) return
      const all = await db.allNodes()
      const taken = all.find((n) => !n.deleted_at && n.config?.obsidian?.root?.toLowerCase() === root.toLowerCase())
      if (taken) return setError(`Dieser Ordner ist schon mit „${taken.title}“ verbunden.`)
      const obsidian = { root, files: {}, assets: {} }
      if (id) {
        if ((await invoke('list_folder', { root })).length) return setError('Bitte einen leeren Ordner wählen: Nexora schreibt das Notizbuch hinein und überschreibt nichts.')
        const before = all.find((n) => n.id === id)
        await db.update(id, { config: { ...before.config, obsidian } }, before)
      } else id = (await db.create('notebook', null, root.split(/[\\/]/).pop() || 'Obsidian', { config: { obsidian }, area: areaValue })).id
      setNotice('Obsidian-Ordner wird verbunden …')
      const r = await queueVault(() => syncVault(id, vaultApi(new Set())))
      reload()
      actions.openHere(id)
      setNotice(`Mit Obsidian verbunden: ${r.neu} Seiten übernommen, ${r.geschrieben} Dateien geschrieben. Ab jetzt gleicht Nexora alle 5 Sekunden ab.`)
    } catch (e) {
      setError(`Obsidian verbinden: ${e.message ?? e}`)
    }
  }
  // Verbindung lösen: Seiten und Dateien bleiben, es wird nur nicht mehr abgeglichen
  async function disconnectVault(id) {
    const nb = (await db.allNodes()).find((n) => n.id === id)
    if (!nb?.config?.obsidian) return
    const { obsidian, ...config } = nb.config
    await queueVault(() => db.update(id, { config }, nb))
    reload()
    setNotice(`„${nb.title}“ ist nicht mehr mit ${obsidian.root} verbunden. Seiten und Dateien bleiben.`)
  }

  async function importForeign(style) {
    let temp = null
    try {
      const notion = style === 'notion'
      const picked = notion
        ? await openDialog({ title: 'Notion-Export wählen (Format „Markdown & CSV“)', filters: [{ name: 'Notion-Export', extensions: ['zip'] }] })
        : await openDialog({ directory: true, title: 'Obsidian-Vault (Ordner) wählen' })
      if (!picked) return
      setNotice('Import läuft …')
      const root = notion ? (temp = await invoke('unzip_import', { path: picked })) : picked
      const path = (rel) => `${root}\\${rel.replaceAll('/', '\\')}`
      const files = await invoke('list_folder', { root })
      const texts = new Map()
      for (const f of files) if ((notion ? /\.(md|csv)$/i : /\.md$/i).test(f.rel)) texts.set(f.rel, decodeText(new Uint8Array(await invoke('read_text_file', { path: path(f.rel) }))))
      const input = { files, texts, title: picked.split(/[\\/]/).pop().replace(/\.zip$/i, '') }
      // Erst planen, um die verlinkten Bilder und Dateien zu kennen; die kommen in den Datenordner, dann wird endgültig geplant
      const assets = new Map()
      let failed = 0
      for (const rel of planImport(style, { ...input, makeId: () => crypto.randomUUID() }).used) {
        try {
          if (IMAGE.test(rel)) assets.set(rel, { src: await importImage(path(rel)) })
          else {
            const [file, size] = await invoke('import_attachment', { source: path(rel), id: crypto.randomUUID(), name: null })
            assets.set(rel, { file, size })
          }
        } catch {
          failed++
        }
      }
      const { nodes: list } = planImport(style, { ...input, assets, makeId: () => crypto.randomUUID() })
      if (list.length < 2) return setError(notion ? 'Keine Seiten gefunden. Beim Export in Notion das Format „Markdown & CSV“ wählen.' : 'Keine Markdown-Dateien in diesem Ordner.')
      const book = await addNotebook(list)
      const count = (k, one, many) => {
        const n = list.filter((x) => x.kind === k).length
        return `${n} ${n === 1 ? one : many}`
      }
      const lists = list.some((n) => n.kind === 'database') ? `, ${count('database', 'Liste', 'Listen')} mit ${count('row', 'Punkt', 'Punkten')}` : ''
      const copied = assets.size ? `, ${assets.size} ${assets.size === 1 ? 'Bild oder Datei' : 'Bilder und Dateien'}` : ''
      setNotice(`„${book.title}“ importiert: ${count('page', 'Seite', 'Seiten')}${lists}${copied}${failed ? `; ${failed} nicht übernommen` : ''}.`)
    } catch (e) {
      setError(`Import: ${e.message ?? e}`)
    } finally {
      if (temp) invoke('drop_import', { dir: temp }).catch(() => {})
    }
  }

  // Ziel beim Ziehen im Baum: zone 'before' | 'after' | 'inside' relativ zu target; null = nicht erlaubt
  function placement(id, targetId, zone) {
    const node = tree.alive.get(id)
    const target = tree.alive.get(targetId)
    if (!node || !target || id === targetId) return null
    const parent = zone === 'inside' ? target : tree.alive.get(target.parent_id) ?? null
    if (parent && pathOf(parent.id).some((n) => n.id === id)) return null
    if (!PARENTS[node.kind]?.includes(parent?.kind ?? null)) return null
    const sibs = tree.children(parent?.id ?? null).filter((n) => n.id !== id)
    if (zone === 'inside') return { parent_id: parent.id, sort: (sibs.at(-1)?.sort ?? 0) + 1000 }
    const i = sibs.findIndex((n) => n.id === target.id)
    const [prev, next] = zone === 'before' ? [sibs[i - 1], target] : [target, sibs[i + 1]]
    const sort = prev && next ? (prev.sort + next.sort) / 2 : prev ? prev.sort + 1000 : next.sort - 1000
    return { parent_id: parent?.id ?? null, sort }
  }

  const actions = {
    fromTemplate,
    showNews: () => setNews(appVersion),
    showNotices: () => setInfo('meldungen'),
    showShortcuts: () => setInfo('kuerzel'),
    startSetup: () => setSetup({ first: false }),
    // Rundgang: Seitenleiste muss sichtbar sein; Seite und Liste aus dem aktiven Bereich, die Hilfeseite zuerst
    startTour() {
      setLook({ sidebarHidden: false })
      setFocusMode(false)
      const of = (kind) => [...areaTree.alive.values()].filter((n) => n.kind === kind && !n.template)
      const pages = of('page')
      setTour({ stations: tourStations({ page: (pages.find((n) => n.title === HELP_TITLE) ?? pages[0])?.id, list: of('database')[0]?.id }), back: current })
    },
    // Notizbuch aus der Einrichtung. Beim ersten Start ist das Beispiel-Notizbuch schon da: umbenennen oder in den Papierkorb
    // (nicht endgültig löschen, falls doch schon etwas darin steht). Gibt den Text für den Assistenten zurück, bei Fehlern null
    async setupNotebook(first, name, choice) {
      try {
        const title = name.trim() || 'Mein Notizbuch'
        let open = null
        if (first) {
          if (choice === 'keins') await db.trash(SEED_BOOK)
          else {
            await db.update(SEED_BOOK, { title })
            if (choice === 'leer') await db.trash(SEED_SECTION)
            open = choice === 'leer' ? SEED_BOOK : null
          }
        } else if (choice !== 'keins') {
          const book = await db.create('notebook', null, title, { area: areaValue, sort: (tree.roots.at(-1)?.sort ?? 0) + 1000 })
          if (choice === 'beispiele') {
            const section = await db.create('section', book.id, 'Erste Schritte')
            const page = await db.create('page', section.id, 'Willkommen')
            await db.update(page.id, { body: WELCOME })
            await addExamples(section.id)
            setExpanded((s) => new Set([...s, book.id, section.id]))
          }
          open = book.id
        }
        setNodes(await db.allNodes())
        if (open) setCurrent(open)
        return choice === 'keins' ? 'Das Beispiel-Notizbuch liegt im Papierkorb.' : `Notizbuch „${title}“ ist eingerichtet.`
      } catch (e) {
        fail(e)
        return null
      }
    },
    // Benutzer-Anzeige → Nach Updates suchen
    async checkUpdates() {
      const found = await updates.check()
      // check() gibt bei einem Fehler nichts zurück (undefined), ohne neue Version null
      setNotice(found ? `Version ${found.version} ist da: unten links „jetzt installieren“, sonst kommt sie beim nächsten Start.` : found === undefined ? 'Keine Verbindung zum Update-Server.' : `Nexora ${appVersion} ist aktuell.`)
    },
    // Seitenleiste, Seite: in neuem Reiter öffnen, als Reiter anpinnen oder lösen
    openTab: (id) => actions.openHere(id, true),
    isPinned: (id) => tabState.tabs.some((t) => t.view === id && t.pinned),
    pinPage(id) {
      changeTabs((s) => {
        const t = s.tabs.find((x) => x.view === id)
        return t ? T.pin(s, t.key, !t.pinned) : T.openTab(s, id, { pinned: true })
      })
    },
    importFiles,
    exportTree,
    exportNexora,
    importNexora,
    importForeign,
    connectVault,
    disconnectVault,
    canMove: (id, targetId, zone) => !!placement(id, targetId, zone),
    move(id, targetId, zone) {
      const to = placement(id, targetId, zone)
      if (!to) return
      save(id, to)
      if (to.parent_id) setExpanded((s) => new Set([...s, to.parent_id]))
    },
    // Im Seitenfenster geht alles ins Hauptfenster; dort je nach Einstellung in ein eigenes Fenster
    open(id) {
      if (windowPage) {
        if (id !== windowPage) emitTo('main', 'open-page', id).catch(() => {})
        return
      }
      const kind = tree.alive.get(id)?.kind
      if ((kind === 'page' || kind === 'row') && (windowMode === 'always' || (windowMode === 'ctrl' && modifier.current))) return actions.openWindow(id)
      actions.openHere(id)
    },
    meeting: () => setMeeting(true),
    openWindow(id, at) {
      setWindows((s) => new Set([...s, id]))
      openPageWindow(id, at ?? {}).catch((e) => {
        setError(`Fenster nicht geöffnet: ${e}`)
        setWindows((s) => new Set([...s].filter((x) => x !== id)))
      })
    },
    openHere(id, newTab = false) {
      changeTabs((s) => T.show(s, id, newTab))
      setFresh(null)
      if (!['trash', 'today', 'inbox', 'settings', 'snippets', 'jobs', 'calendar', 'journal', 'stats'].includes(id)) {
        db.touch(id).catch(() => {})
        const node = tree.alive.get(id)
        setExpanded((s) => new Set([...s, ...pathOf(id).slice(0, -1).map((n) => n.id), ...(['notebook', 'section'].includes(node?.kind) ? [id] : [])]))
      }
    },
    oneNoteDialog: () => setOneNote({ busy: '' }),
    async oneNoteConnect(book) {
      try {
        const nb = await db.create('notebook', null, book.name, { config: { onenote: { id: book.id } }, area: areaValue })
        await reload()
        setOneNote(null)
        actions.openHere(nb.id)
        actions.oneNoteSync(nb.id)
      } catch (e) {
        setError(`OneNote: ${e}`)
      }
    },
    // Abgleich im Hintergrund. Von Hand: Fenster unten rechts mit Fortschritt; silent (automatisch): still, nur ein
    // Hinweis, wenn sich etwas geändert hat. Läuft schon einer, wird er nur sichtbar gemacht
    async oneNoteSync(id, { silent = false } = {}) {
      if (syncing.current) return void (silent || setOneNoteRun((r) => r && { ...r, silent: false }))
      syncing.current = true
      stopSync.current = false
      const all = await db.allNodes()
      const nb = all.find((n) => n.id === id)
      const show = (patch) => setOneNoteRun((r) => r && { ...r, ...patch })
      setOneNoteRun({ id, title: nb?.title || 'Notizbuch', text: 'OneNote wird gefragt …', done: 0, total: 0, silent })
      try {
        const api = {
          all: db.allNodes,
          create: db.create,
          update: db.update,
          loadBody: db.loadBody,
          snapshot: db.snapshot,
          saveImage: saveImageBytes,
          toMarkdown: htmlToMarkdown,
          importFile: (source, name) => invoke('import_attachment', { source, id: crypto.randomUUID(), name }),
          ink: (data) => invoke('onenote_ink', { data }),
          picture: (data, width) => invoke('onenote_picture', { data, width }),
          parse: markdownToJson,
          toHtml: jsonToHtml,
          progress: show,
          stopped: () => stopSync.current,
          // vor dem Umbau in Ordner oder dem Neuübernehmen aller Seiten: Kopie der Datenbank im Datenordner
          async before() {
            show({ text: 'Sicherung vor dem Umbau …', total: 0 })
            try {
              // lokal in den Datenordner: hängt nicht davon ab, ob das Sicherungsziel erreichbar ist
              await db.vacuumInto(await join(await appConfigDir(), `nexora-sicherung-vor-onenote-umbau-${new Date().toLocaleString('sv-SE').replace(/[-: ]/g, '')}.db`))
            } catch (e) {
              throw new Error(`Sicherung vor dem Umbau fehlgeschlagen, nichts geändert: ${e}`)
            }
          },
        }
        // eingeschaltet: erst Nexora → OneNote, dann wie immer OneNote → Nexora
        const pushed = oneNoteLink(nb)?.write ? await pushNotebook(nb, all, api) : null
        const pulled = await syncNotebook(nb, all, { ...api, written: new Set(pushed?.written) })
        const report = { ...pushed, ...pulled, touched: [...(pushed?.touched ?? []), ...pulled.touched] }
        await reload()
        // offene Seiten holen den neuen Stand (oder fragen, wenn gerade getippt wird)
        for (const touched of new Set(report.touched)) dispatchEvent(new CustomEvent('nexora-extern', { detail: touched }))
        const changed = report.neu + report.geaendert + report.konflikte + (report.geschrieben ?? 0) + (report.angelegt ?? 0) + (report.fehler?.length ?? 0)
        if (silent) (setOneNoteRun((r) => (r?.silent ? null : { ...r, finished: true, text: describeReport(report) })), changed && setNotice(describeReport(report)))
        else show({ finished: true, text: describeReport(report) })
        return { text: describeReport(report) }
      } catch (e) {
        await reload()
        // automatisch und nicht angesehen: Fehler still (OneNote zu, kein Netz …), beim nächsten Mal wieder
        setOneNoteRun((r) => (r?.silent ? null : { ...r, finished: true, error: `Abgleich ${stopSync.current ? 'abgebrochen' : `fehlgeschlagen: ${e.message ?? e}`}` }))
        return { error: String(e.message ?? e) }
      } finally {
        syncing.current = false
      }
    },
    oneNoteUnlink(id) {
      save(id, { config: null })
      setNotice('Verbindung zu OneNote gelöst. Die Seiten bleiben in Nexora.')
    },
    // Rückschreiben pro Notizbuch: an macht die Seiten bearbeitbar (beim nächsten Abgleich, der gleich startet),
    // aus sperrt sie wieder
    async oneNoteWrite(id, on) {
      const all = await db.allNodes()
      const nb = all.find((n) => n.id === id)
      if (!oneNoteLink(nb)) return
      await db.update(id, { config: { ...nb.config, onenote: { ...oneNoteLink(nb), write: on } } }, nb)
      const byId = new Map(all.map((n) => [n.id, n]))
      const below = (n) => {
        for (let p = byId.get(n.parent_id); p; p = byId.get(p.parent_id)) if (p.id === id) return true
        return false
      }
      // an: schon vorbereitete Seiten (Kästen bekannt) gleich frei, die übrigen beim Einlesen gleich danach
      for (const n of all)
        if (n.kind === 'page' && oneNoteLink(n)?.id && below(n) && (!on || oneNoteLink(n).boxes)) await db.update(n.id, { locked: on ? 0 : 1 })
      await reload()
      setNotice(
        on
          ? 'Nexora schreibt Änderungen an diesem Notizbuch beim Abgleich nach OneNote. Die Seiten werden dabei bearbeitbar.'
          : 'Nexora schreibt nicht mehr nach OneNote. Die Seiten sind wieder gesperrt.',
      )
      if (on) actions.oneNoteSync(id)
    },
    toggle(id) {
      setExpanded((s) => {
        const next = new Set(s)
        next.has(id) ? next.delete(id) : next.add(id)
        return next
      })
    },
    async add(kind, parentId, template) {
      if (kind === 'row') return addRow(parentId, '', {}, true)
      try {
        const config = kind === 'database' ? (template === 'lop' ? lopConfig() : emptyConfig()) : null
        const title = template === 'lop' ? 'Offene Punkte' : DEFAULT_TITLE[kind]
        const node = await db.create(kind, parentId, title, { config, area: parentId ? null : areaValue })
        if (template === 'frei') await db.update(node.id, { body: CANVAS })
        setNodes((ns) => [...ns, node])
        rememberNew(node)
        if (kind === 'page') db.journal('angelegt', node.id, title).catch(() => {})
        if (parentId) setExpanded((s) => new Set([...s, parentId]))
        if (kind === 'page') {
          setCurrent(node.id)
          setFresh(node.id)
        } else if (kind === 'database') {
          setCurrent(node.id)
        } else {
          setRenaming(node.id)
        }
      } catch (e) {
        fail(e)
      }
    },
    startRename: setRenaming,
    setArea(next) {
      setArea(next)
      db.setSetting('area', next).catch(fail)
      emit('bereich', next).catch(() => {})
      // offene Seite aus dem anderen Bereich nicht stehen lassen
      if (tree.alive.has(current) && tree.areaOf(current) !== next) {
        // zum letzten Reiter, den der Bereich zeigt; gibt es keinen, ein neuer mit Heute
        const shown = (t) => VIEWS[t.view] || (tree.alive.has(t.view) && tree.areaOf(t.view) === next)
        changeTabs((s) => (s.tabs.some(shown) ? { ...s, active: s.tabs.filter(shown).at(-1).key } : T.openTab(s, 'today', { atEnd: true })))
      }
    },
    moveArea(id) {
      const n = tree.alive.get(id)
      const to = n.area === 'privat' ? null : 'privat'
      if (save(id, { area: to }) === false) return
      setNotice(`„${n.title || 'Ohne Titel'}“ liegt jetzt im Bereich ${to ? 'Privat' : 'Arbeit'}.`)
      if (current && pathOf(current).some((p) => p.id === id)) setCurrent('today')
    },
    rename(id, title) {
      setRenaming(null)
      const node = tree.alive.get(id)
      if (node && title !== node.title) save(id, { title: title.trim() || node.title })
    },
    save,
    share: setSharing,
    remove(id) {
      const n = tree.alive.get(id)
      if (save(id, { deleted_at: new Date().toISOString() }) === false) return
      setNotice({ text: `„${n?.title || 'Ohne Titel'}“ liegt im Papierkorb.`, label: 'Rückgängig', run: () => undoKeys.current.undo() }) // aktueller Stand, nicht der beim Löschen
      if (windowPage === id) getCurrentWindow().close().catch(() => {})
      else if (current && pathOf(current).some((n) => n.id === id)) setCurrent(tree.alive.get(id)?.parent_id ?? 'today')
    },
  }
  openHereRef.current = actions.openHere
  oneNoteSyncRef.current = actions.oneNoteSync

  const toggleRow = (row) => save(row.id, { props: toggleDone(row, fieldsOf(dbOf(row))) })

  async function assign(row, list) {
    try {
      const rules = createdProps(list, await numbered(list, row.props ?? {}))
      if (save(row.id, { parent_id: list.id, props: rules.props }) === false) return
      db.addActivity(row.id, 'change', `Zugeteilt: ${list.title || 'Ohne Titel'}`).catch(() => {})
      announce(row, list, rules.fired)
    } catch (e) {
      fail(e)
    }
  }

  if (nodes === null) {
    return <div className="grid h-full place-items-center text-muted">{error || 'Lädt …'}</div>
  }

  const node = tree.alive.get(current)
  const favorites = nodes.filter((n) => n.favorite && tree.alive.has(n.id) && tree.areaOf(n.id) === area)
  // Reiter wie Favoriten nur im aktiven Bereich; feste Ansichten (Heute, Eingang …) in beiden
  const shownTab = (t) => VIEWS[t.view] || (tree.alive.has(t.view) && tree.areaOf(t.view) === area)
  const tabItems = tabState.tabs.filter(shownTab).map((t) => ({ ...t, node: tree.alive.get(t.view) }))
  const tabActions = {
    select: (key) => changeTabs((s) => ({ ...s, active: key })),
    close: (key) => changeTabs((s) => T.close(s, key)),
    pin: (key, on) => changeTabs((s) => T.pin(s, key, on)),
    move: (key, target, side) => changeTabs((s) => T.move(s, key, target, side)),
    closeOthers: (key) => changeTabs((s) => T.closeOthers(s, key)),
    closeRight: (key) => changeTabs((s) => T.closeRight(s, key)),
    add: () => changeTabs((s) => T.openTab(s, 'today', { atEnd: true })),
    // aus dem Baum auf die Reiterleiste gezogen
    dropNode(id, target, side) {
      if (!tree.alive.has(id)) return
      changeTabs((s) => T.dropIn(s, id, target, side))
      db.touch(id).catch(() => {})
    },
    // herausgezogen: die Seite wandert in ein eigenes Fenster
    window(key, at) {
      const t = tabState.tabs.find((x) => x.key === key)
      if (!t) return
      actions.openWindow(t.view, at)
      changeTabs((s) => T.close(s, key))
    },
  }
  tabKeys.current = { close: () => tabActions.close(tabsRef.current.active), add: tabActions.add, cycle: (dir) => changeTabs((s) => T.cycle(s, dir, s.tabs.filter(shownTab))) }
  const trashed = nodes.filter((n) => n.deleted_at)
  const allRows = [...tree.alive.values()].filter((n) => n.kind === 'row')
  const people = peopleList(peopleSaved, allRows)
  // gespeichert wird immer die ganze Liste (auch Namen, die bisher nur in Punkten standen)
  const savePeople = (list) => (setPeopleSaved(list), db.setSetting('personen', JSON.stringify(list)).catch(fail))
  // Umbenennen und Entfernen gelten auch für die Punkte, in denen die Person zuständig ist
  function renamePerson(old, name) {
    name = name.trim()
    if (!name || name === old) return
    savePeople(people.filter((p) => p.name !== old && p.name.toLowerCase() !== name.toLowerCase()).concat({ ...people.find((p) => p.name === old), name }))
    for (const r of allRows) if (personsOf(r.props?.person).includes(old)) save(r.id, { props: renameIn(r.props, old, name) })
  }
  function removePerson(name) {
    savePeople(people.filter((p) => p.name !== name))
    for (const r of allRows) {
      const rest = personsOf(r.props?.person).filter((p) => p !== name)
      if (rest.length !== personsOf(r.props?.person).length) save(r.id, { props: { ...r.props, person: rest.length ? rest : null } })
    }
  }
  // Heute, Eingang, Kalender, Suche, Tagebuch, Statistik zeigen nur den aktiven Bereich; Erinnerungen kommen aus beiden
  const inArea = (n) => tree.areaOf(n.id) === area
  const areaAlive = areaTree.alive
  const liveRows = allRows.filter(inArea)
  const inboxRows = tree.rows(null).filter(inArea)
  const shownEvents = area === 'arbeit' ? events : [] // Outlook ist der Arbeitskalender
  const databases = [...areaAlive.values()]
    .filter((n) => n.kind === 'database')
    .map((d) => ({ ...d, title: pathOf(d.id).map((p) => p.title || 'Ohne Titel').join(' / ') }))
  const myRows = allRows.filter(forMe)
  const todayRows = myRows.filter(inArea)
  // Zugewiesenes, das es hier gibt, noch offen ist und mir noch gehört (auch wenn gerade keine Verbindung besteht)
  const assignedRows = assigned.list.map((a) => ({ ...a, row: tree.alive.get(a.node) })).filter(({ row }) => {
    const book = row && teamBook(row.id)
    return book && inArea(row) && hasAccount(row.props, book.user_id) && !isDone(row, fieldsOf(dbOf(row)))
  })
  // Erst wenn klar ist, was Team-Listen sind: sonst käme nach dem Start kurz auch Fremdes
  live.current = team.ready && { rows: myRows, dbOf, work: myRows.filter((r) => tree.areaOf(r.id) !== 'privat') }
  // Seitenlinks brauchen den aktuellen Titel auch beim Speichern als Markdown
  const byId = new Map(nodes.map((n) => [n.id, n]))
  setLinkData({ get: (id) => byId.get(id), list: () => [...tree.alive.values()] })
  const findPerson = (name) => setSearching(quickName('@', name))
  const mentionPeople = (list) => setMentionData({ people: list, find: findPerson, add: (name) => {
    if (list.some((p) => p.name.toLowerCase() === name.toLowerCase())) return
    // sofort für den Editor (der Chip erscheint mit dem Einfügen), gespeichert wie unter Einstellungen → Personen
    mentionPeople([...list, { name }])
    savePeople([...list, { name }])
  } })
  mentionPeople(people)
  const app = {
    alive: tree.alive,
    // Bereich der Seite, die hier bearbeitet wird; ein Seitenfenster kann in einem anderen liegen als das Hauptfenster
    textArea: windowPage ? tree.areaOf(windowPage) : area,
    openAiSettings: () => (setSettingsTab('ki'), actions.open('settings')),
    openTeamSettings: () => (setSettingsTab('team'), actions.open('settings')),
    team: { ...team, of: teamBook, members: membersOf, refreshMembers },
    openSpeechSettings: () => (setSettingsTab('sprache'), actions.open('settings')),
    areaOf: tree.areaOf,
    // Seite für eine Mitschrift: gleich mit Inhalt anlegen und öffnen
    createPage: async (parentId, title, body) => {
      const node = await db.create('page', parentId, title, { area: parentId ? null : areaValue })
      await db.update(node.id, { body })
      setNodes((ns) => [...ns, node])
      actions.open(node.id)
      return node.id
    },
    databases,
    open: actions.open,
    // Mittelklick auf einen Eintrag; ein Seitenfenster hat keine Reiter, dort geht es ins Hauptfenster
    openTab: windowPage ? actions.open : actions.openTab,
    notice: setNotice,
    people,
    savePeople,
    findPerson,
    renamePerson,
    removePerson,
    pinPage: windowPage ? null : actions.pinPage,
    // Vorschläge nach # in „Neuer Punkt“: Tags aller Listen und schon benutzte
    tagNames: [...new Set([...databases.flatMap((d) => (fieldsOf(d).find((f) => f.id === 'tags')?.options ?? []).map((o) => o.name)), ...allRows.flatMap((r) => r.props?.tags ?? [])])].sort((a, b) => a.localeCompare(b, 'de')),
    oneNoteRun,
    oneNoteSync: actions.oneNoteSync,
    profile,
    saveProfile: (p) => (setProfile(p), db.setSetting('profil', JSON.stringify(p)).catch(fail)),
    comments: { look: commentLook, of: (id) => comments.get(id), refresh: refreshComments, save: (look) => (setCommentLook(look), db.setSetting('kommentare', JSON.stringify(look)).catch(fail)) },
    isPinned: actions.isPinned,
    unlockVault,
    vaultCopy,
    lockVault,
    vaultOpen,
    rowsOf: tree.rows,
    addRow,
    toggleRow,
    rowsFromChecklist,
    exportAll: () => exportTree(tree.roots.map((n) => n.id), true),
    templates: [...tree.alive.values()].filter((n) => n.template),
  }
  slashApp.current = app
  const commands = [
    { label: 'Besprechung mitschreiben', run: () => setMeeting(true) },
    { label: 'Heute', run: () => actions.open('today') },
    { label: 'Eingang', run: () => actions.open('inbox') },
    { label: 'Kalender', run: () => actions.open('calendar') },
    { label: 'Snippets', run: () => actions.open('snippets') },
    { label: 'Aufgaben', run: () => actions.open('jobs') },
    { label: 'Tagebuch', run: () => actions.open('journal') },
    { label: 'Statistik', run: () => actions.open('stats') },
    { label: 'Schnellerfassung', run: () => invoke('toggle_capture') },
    { label: 'Fokus-Modus (Strg+Umschalt+F)', run: () => setFocusMode((f) => !f) },
    { label: 'Neues Notizbuch', run: () => actions.add('notebook', null) },
    { label: 'Einrichtung starten', run: () => actions.startSetup() },
    { label: 'Rundgang durch Nexora', run: () => actions.startTour() },
    { label: 'Nexora-Datei importieren …', run: () => actions.importNexora() },
    { label: 'Obsidian-Vault importieren …', run: () => actions.importForeign('obsidian') },
    { label: 'Obsidian-Vault verbinden (laufend abgleichen) …', run: () => actions.connectVault() },
    { label: 'Notion-Export importieren (Zip) …', run: () => actions.importForeign('notion') },
    { label: 'Tastenkürzel (F1)', run: () => actions.showShortcuts() },
    { label: 'Letzte Meldungen', run: () => actions.showNotices() },
    { label: 'Einstellungen', run: () => actions.open('settings') },
    { label: 'Papierkorb', run: () => actions.open('trash') },
    { label: 'Darstellung: Hell', run: () => setLook({ mode: 'light' }) },
    { label: 'Darstellung: Dunkel', run: () => setLook({ mode: 'dark' }) },
    { label: 'Darstellung: Wie Windows', run: () => setLook({ mode: 'system' }) },
    { label: 'Seitenleiste ein-/ausklappen (Strg+Umschalt+L)', run: () => setLook({ sidebarHidden: !look.sidebarHidden }) },
    { label: 'Aussehen anpassen', run: () => (setSettingsTab('aussehen'), actions.open('settings')) },
  ]
  const t = today()
  const counts = {
    inbox: inboxRows.filter((r) => !isDone(r, fieldsOf(null))).length + assignedRows.length,
    today: todayRows.filter((r) => !isDone(r, fieldsOf(dbOf(r))) && [r.props?.due, r.props?.followup].some((d) => d && dayOf(d) <= t)).length,
  }

  // Drucken oder als PDF/Word speichern (mode 'print' | 'pdf' | 'word'): Seite, auf Wunsch mit allen Unterseiten
  // (Tiefe zuerst, wie in der Seitenleiste), alles in eine Datei
  const subpages = (id) => tree.children(id).filter((n) => n.kind === 'page').flatMap((n) => [n, ...subpages(n.id)])
  async function printPage(page, withKids, mode = 'print') {
    const kids = page.kind === 'page' ? subpages(page.id) : []
    if (withKids === undefined && kids.length) return setPrinting({ ask: page, count: kids.length, mode })
    const list = [page, ...(withKids ? kids : [])]
    let target
    if (mode !== 'print') {
      const ext = mode === 'pdf' ? 'pdf' : 'docx'
      setPrinting(null)
      target = await saveDialog({ title: mode === 'pdf' ? 'Als PDF speichern' : 'Als Word-Datei speichern', defaultPath: `${safeName(page.title)}.${ext}`, filters: [{ name: mode === 'pdf' ? 'PDF' : 'Word-Dokument', extensions: [ext] }] }).catch(fail)
      if (!target) return
      if (!target.toLowerCase().endsWith(`.${ext}`)) target += `.${ext}`
    }
    setPrinting({ mode, target, pages: list.map((n) => ({ node: n, path: n.kind !== 'row' ? pathOf(n.id).slice(0, -1) : dbOf(n) ? pathOf(dbOf(n).id) : [{ id: 'inbox', title: 'Eingang' }], fields: n.kind === 'row' ? fieldsOf(dbOf(n)) : null, list: dbOf(n) })) })
  }

  let view
  if (current === 'trash') {
    view = (
      <TrashView
        items={trashed}
        onRestore={(id) => {
          // gelöschte Eltern mit zurückholen, sonst bliebe die Seite unsichtbar
          const byId = new Map(nodes.map((n) => [n.id, n]))
          for (let n = byId.get(id); n; n = byId.get(n.parent_id)) {
            if (n.deleted_at) save(n.id, { deleted_at: null })
          }
        }}
        onPurge={(id) => {
          setNodes((ns) => ns.filter((n) => n.id !== id && !isBelow(ns, n, id)))
          db.purge(id).catch(fail)
        }}
      />
    )
  } else if (current === 'settings') {
    view = (
      <Settings
        hotkeys={hotkeys}
        hotkeyBusy={hotkeyBusy}
        onHotkey={changeHotkey}
        backup={backup}
        onBackupNow={() => doBackup(true)}
        updates={updates}
        windowMode={windowMode}
        outlook={outlook}
        onOutlook={setOutlookOption}
        onOutlookSync={outlookSync}
        onWindowMode={(m) => (setWindowMode(m), db.setSetting('window-mode', m).catch(fail))}
        tab={settingsTab}
        onTab={setSettingsTab}
      />
    )
  } else if (current === 'calendar') {
    view = (
      <div className="h-full overflow-y-auto px-6 pb-24 pt-14 md:px-12">
        <h1 className="mb-6 flex items-center gap-3 text-[32px] font-semibold leading-tight tracking-tight">
          <CalendarBlank size={28} className="text-accent" /> Kalender
        </h1>
        <CalendarView rows={liveRows} dbOf={dbOf} events={shownEvents} field="due" hideDone onOpen={actions.open} onRow={save} onAdd={(title, props) => addRow(null, title, props)} />
      </div>
    )
  } else if (current === 'journal') {
    view = (
      <Journal
        alive={areaAlive}
        rows={liveRows}
        dbOf={dbOf}
        area={area}
        areaOf={tree.areaOf}
        sections={[...areaAlive.values()].filter((n) => n.kind === 'section').map((s) => ({ id: s.id, title: pathOf(s.id).map((p) => p.title || 'Ohne Titel').join(' / ') }))}
        onOpen={actions.open}
        onSavePage={savePage}
      />
    )
  } else if (current === 'stats') {
    view = <Stats rows={liveRows} dbOf={dbOf} lists={databases} />
  } else if (current === 'jobs') {
    const notebooks = [...tree.alive.values()].filter((n) => n.kind === 'notebook')
    view = <Jobs state={jobState} notebooks={notebooks} oneNoteBooks={notebooks.filter((n) => oneNoteLink(n)?.id)} alive={tree.alive} />
  } else if (current === 'snippets') {
    view = <Snippets alive={areaAlive} pathOf={pathOf} onOpen={actions.open} />
  } else if (current === 'today') {
    view = <Today rows={todayRows} dbOf={dbOf} events={shownEvents} onOpen={actions.open} onToggle={toggleRow} onFollowUp={followUp} />
  } else if (current === 'inbox') {
    view = (
      <Inbox
        rows={inboxRows}
        assigned={assignedRows}
        onSeen={assigned.see}
        dbOf={dbOf}
        databases={databases}
        onOpen={actions.open}
        onToggle={toggleRow}
        onAdd={(title, props) => addRow(null, title, props)}
        onAssign={assign}
        hotkey={hotkeyLabel(hotkeys.capture)}
      />
    )
  } else if (windowPage && !node) {
    view = (
      <div className="grid h-full place-items-center text-center text-muted">
        <div>
          <p className="mb-3">Diese Seite liegt im Papierkorb oder wurde gelöscht.</p>
          <button onClick={() => getCurrentWindow().close()} className="rounded-md border border-line px-3 py-1.5 hover:bg-hover hover:text-text">Fenster schließen</button>
        </div>
      </div>
    )
  } else if (!windowPage && windows.has(node?.id)) {
    // Dieselbe Seite nie an zwei Stellen bearbeiten, sonst überschreibt ein Fenster das andere
    view = (
      <div className="grid h-full place-items-center px-6 text-center">
        <div className="anim-pop max-w-sm">
          <AppWindow size={32} className="mx-auto mb-3 text-faint" />
          <p className="mb-4 text-muted">„{node.title || 'Ohne Titel'}“ ist in einem eigenen Fenster geöffnet.</p>
          <div className="flex justify-center gap-2">
            <button onClick={() => openPageWindow(node.id)} className="rounded-md bg-accent px-3 py-1.5 font-medium text-white dark:text-bg">Fenster zeigen</button>
            <button onClick={() => closeWindow(node.id)} className="rounded-md border border-line px-3 py-1.5 text-muted hover:bg-hover hover:text-text">Hierher holen</button>
          </div>
        </div>
      </div>
    )
  } else if (node?.kind === 'page' || node?.kind === 'row') {
    const list = node.kind === 'row' ? dbOf(node) : null
    const path = node.kind === 'row' && !list ? [{ id: 'inbox', title: 'Eingang' }, node] : pathOf(node.id)
    view = (
      <Page
        key={node.id}
        node={node}
        path={path}
        autoFocus={fresh === node.id}
        onPatch={patch}
        onSave={save}
        onRemove={actions.remove}
        fields={fieldsOf(list)}
        db={list}
        onAddOption={list && ((fieldId, name) => save(list.id, { config: withTags(list, [name]) }))}
        onFollowUp={followUp}
        onPrint={printPage}
        flushRef={windowPage ? flushRef : undefined}
        onWindow={windowPage ? undefined : () => actions.openWindow(node.id)}
        windowed={
          windowPage && {
            pinned,
            onPin: () => togglePin().catch((e) => setError(String(e))),
            onMain: () => emitTo('main', 'open-page', node.id).then(() => getCurrentWindow().close()).catch(() => {}),
          }
        }
      />
    )
  } else if (node?.kind === 'database') {
    view = (
      <DatabaseView
        key={node.id}
        db={node}
        rows={tree.rows(node.id)}
        onOpen={actions.open}
        onAdd={(title, props) => addRow(node.id, title, props)}
        onRow={save}
        onMany={saveMany}
        onConfig={(config) => save(node.id, { config })}
        onTitle={(title) => save(node.id, { title })}
        onSave={save}
      />
    )
  } else if (node) {
    view = <Overview node={node} kids={tree.children(node.id)} onOpen={actions.open} onAdd={actions.add} onSave={save} />
  } else {
    view = <div className="grid h-full place-items-center text-muted">Wähle links eine Seite oder lege ein Notizbuch an.</div>
  }

  return (
    <AppContext.Provider value={app}>
    <div className="flex h-full flex-col" data-focus={focusMode || undefined}>
      <TitleBar>
        {windowPage ? (
          <>
            <span data-tauri-drag-region className="min-w-0 self-center truncate text-sm text-muted">{windowTitle || 'Ohne Titel'}</span>
            {/* Seiten haben den Pin oben in der Seite, Ansichten und Listen hier */}
            {!['page', 'row'].includes(node?.kind) && (
              <button
                aria-label={pinned ? 'Nicht mehr im Vordergrund' : 'Immer im Vordergrund'}
                title={pinned ? 'Nicht mehr im Vordergrund' : 'Immer im Vordergrund'}
                onClick={() => togglePin().catch((e) => setError(String(e)))}
                className="ml-1 grid size-7 shrink-0 place-items-center self-center rounded-md text-muted hover:bg-hover hover:text-text"
              >
                <PushPin size={14} weight={pinned ? 'fill' : 'regular'} className={pinned ? 'text-accent' : ''} />
              </button>
            )}
          </>
        ) : (
          !focusMode && (
            <Tabs
              tabs={tabItems}
              active={tabState.active}
              onSelect={tabActions.select}
              onClose={tabActions.close}
              onPin={tabActions.pin}
              onMove={tabActions.move}
              onCloseOthers={tabActions.closeOthers}
              onCloseRight={tabActions.closeRight}
              onNew={tabActions.add}
              onWindow={tabActions.window}
              onDropNode={tabActions.dropNode}
            />
          )
        )}
        {focusMode && (
          <button onClick={() => setFocusMode(false)} className="my-1.5 ml-2 shrink-0 self-center rounded-md px-2 py-1 text-xs text-faint hover:bg-hover hover:text-text">
            Fokus beenden (Esc)
          </button>
        )}
      </TitleBar>
      <div className="flex min-h-0 flex-1">
      {!windowPage && !focusMode && look.sidebarHidden && <Rail current={current} counts={counts} actions={actions} onSearch={() => setSearching(true)} />}
      {!windowPage && !focusMode && !look.sidebarHidden && <Sidebar
        tree={areaTree}
        area={area}
        favorites={favorites}
        counts={counts}
        current={current}
        expanded={expanded}
        renaming={renaming}
        actions={actions}
        warning={backup.error ? 'Sicherung fehlgeschlagen, Einstellungen öffnen' : hotkeyError}
        onSearch={() => setSearching(true)}
        updates={updates}
        vaultOpen={vaultOpen}
        onLockVault={lockVault}
      />}
      {/* key: jede Seite frisch; das Einblenden macht setCurrent */}
      <main key={`${current}/${mainBump}`} data-tour="inhalt" className="page-main min-w-0 flex-1 bg-bg"><ErrorBoundary retry>{view}</ErrorBoundary></main>
      </div>

      {printing?.ask && <PrintAsk node={printing.ask} count={printing.count} mode={printing.mode} onChoose={(kids) => (kids === null ? setPrinting(null) : printPage(printing.ask, kids, printing.mode))} />}
      {printing?.pages && (
        <Print
          pages={printing.pages}
          mode={printing.mode}
          target={printing.target}
          onDone={(err) => {
            const saved = printing.target
            setPrinting(null)
            if (err) setError(err)
            else if (saved) setNotice({ text: `Gespeichert: ${saved}`, label: 'Im Ordner zeigen', run: () => revealItemInDir(saved).catch(fail) })
          }}
        />
      )}
      {secretAsk && (
        <SecretDialog
          text={secretAsk.text}
          spans={secretAsk.spans}
          onChoose={(choice) => {
            secretAsk.resolve(choice)
            setSecretAsk(null)
          }}
        />
      )}
      {vaultAsk && (
        <VaultUnlock
          status={vaultAsk.status}
          onDone={(ok) => {
            vaultAsk.resolve(ok)
            setVaultAsk(null)
            if (ok) setVaultOpen(true)
          }}
        />
      )}
      {vaultPick && (
        <VaultPicker
          onDone={(item) => {
            vaultPick.resolve(item)
            setVaultPick(null)
          }}
        />
      )}
      {setup && (
        // vor dem OneNote-Dialog, der aus dem Assistenten heraus darüber aufgeht
        <Setup
          first={setup.first}
          server={setup.server}
          actions={actions}
          hotkeys={hotkeys}
          hotkeyBusy={hotkeyBusy}
          onHotkey={changeHotkey}
          onClose={(withTour) => {
            if (setup.first) db.setSetting('einrichtung', 'fertig').catch(fail)
            setSetup(null)
            if (withTour) actions.startTour()
          }}
        />
      )}
      {oneNote && (
        <OneNoteConnect
          connected={new Set(nodes.filter((n) => n.kind === 'notebook' && !n.deleted_at && oneNoteLink(n)?.id).map((n) => oneNoteLink(n).id))}
          busy={oneNote.busy}
          onConnect={actions.oneNoteConnect}
          onClose={() => setOneNote(null)}
        />
      )}
      {sharing && tree.alive.has(sharing) && <ShareDialog node={tree.alive.get(sharing)} onClose={() => setSharing(null)} />}
      {news && <News version={news} onClose={() => setNews(null)} />}
      {info === 'kuerzel' && <ShortcutsDialog hotkeys={hotkeys} onClose={() => setInfo(null)} />}
      {info === 'meldungen' && <NoticesDialog list={said.current} onClose={() => setInfo(null)} />}
      {tour && (
        <Tour
          stations={tour.stations}
          onOpen={setCurrent}
          onClose={() => {
            setCurrent(tour.back)
            setTour(null)
          }}
        />
      )}
      {searching && <Search initial={typeof searching === 'string' ? searching : ''} tree={areaTree} pathOf={pathOf} commands={commands} onOpen={actions.open} onClose={() => setSearching(false)} />}
      <SpeechBar />
      <MeetingDone app={app} />
      {meeting && <MeetingDialog app={app} onClose={() => setMeeting(false)} />}

      {oneNoteRun && !oneNoteRun.silent && <OneNoteProgress run={oneNoteRun} onStop={() => (stopSync.current = true)} onClose={() => setOneNoteRun(null)} />}
      {notice && !error && (
        // über dem OneNote-Fenster, wenn es offen ist
        <div
          role="status" onMouseEnter={() => setHoldNotice(true)} onMouseLeave={() => setHoldNotice(false)}
          onFocus={() => setHoldNotice(true)} onBlur={() => setHoldNotice(false)}
          className={`anim-toast fixed right-4 z-50 flex max-w-sm items-start gap-3 rounded-lg border border-line bg-raised p-3 shadow-[var(--shadow)] ${oneNoteRun && !oneNoteRun.silent ? 'bottom-40' : 'bottom-4'}`}>
          <span className="flex-1">{typeof notice === 'string' ? notice : notice.text}</span>
          {notice.run && (
            <button onClick={() => (setNotice(''), notice.run())} className="shrink-0 rounded-md px-2 py-0.5 font-medium text-accent hover:bg-hover">
              {notice.label}
            </button>
          )}
          <button aria-label="Schließen" onClick={() => setNotice('')} className="text-muted hover:text-text">
            <X size={16} />
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="anim-toast fixed bottom-4 right-4 z-50 flex max-w-sm items-start gap-3 rounded-lg border border-line bg-raised p-3 shadow-[var(--shadow)]">
          <span className="flex-1 text-danger">{error}</span>
          <button aria-label="Schließen" onClick={() => setError('')} className="text-muted hover:text-text">
            <X size={16} />
          </button>
        </div>
      )}
    </div>
    </AppContext.Provider>
  )
}

function isBelow(nodes, n, ancestorId) {
  const byId = new Map(nodes.map((x) => [x.id, x]))
  for (let p = byId.get(n.parent_id); p; p = byId.get(p.parent_id)) if (p.id === ancestorId) return true
  return false
}

// Beispielinhalt: LOP-Liste mit zwei Punkten und die Hilfeseite zum Nachlesen
async function addExamples(sectionId) {
  const config = lopConfig()
  config.nextNr = EXAMPLE_ROWS.length + 1
  const list = await db.create('database', sectionId, 'Offene Punkte', { config })
  for (const [title, props, dueToday] of EXAMPLE_ROWS) await db.create('row', list.id, title, { props: dueToday ? { ...props, due: today() } : props })
  const help = await db.create('page', sectionId, HELP_TITLE)
  await db.update(help.id, { body: HELP_PAGE })
}

// Einmalig die Beispiele in "Erste Schritte" anlegen. Dass das hier noch nicht lief, heißt: neue Installation, also Einrichtung zeigen
async function seedLop() {
  if (await db.getSetting('seed-lop')) return
  const all = await db.allNodes()
  if (all.some((n) => n.id === SEED_SECTION && !n.deleted_at)) await addExamples(SEED_SECTION)
  await db.setSetting('seed-lop', '1')
  await db.setSetting('einrichtung', 'offen')
}
