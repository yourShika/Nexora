// Team-Notizbücher in der App: verbindet den Abgleich (teamsync.js) mit Datenbank, Server und Dateien.
// Der Token bleibt in Rust (team.rs), das nur die Pfade für Team-Notizbücher zulässt
import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { emit, listen } from '@tauri-apps/api/event'
import { EMPTY, seeAssigned, takeAssigned } from './assigned.js'
import { getSetting, setSetting, sql } from './db.js'
import { textCodec } from './codec.js'
import { createCodeCheck } from './codecheck.js'
import { note } from './errorlog.js'
import { openLive } from './livetext.js'
import { createTeamSync } from './teamsync.js'
import { createTexts } from './teamtext.js'

// Fehler aus team.rs: { message, status, code, offline }
const call = (cmd, args) =>
  invoke(cmd, args).catch((e) => {
    throw Object.assign(new Error(e?.message ?? String(e)), { status: e?.status, code: e?.code, offline: e?.offline })
  })

// Kennung dieses PCs, für alle Fenster gleich
let device = null
try {
  device = localStorage.getItem('team-device') ?? crypto.randomUUID()
  localStorage.setItem('team-device', device)
} catch {}

const texts = createTexts(textCodec)
export const team = createTeamSync({
  sql,
  texts,
  device: device ?? undefined,
  api: async (method, path, body) => JSON.parse(await call('team_request', { method, path, body: body === undefined ? null : JSON.stringify(body) })),
  files: {
    stat: (path, known) => call('team_file_stat', { path, known }),
    upload: (id, path, base) => call('team_file_upload', { id, path, base }),
    download: (id, path, hash, replace) => call('team_file_download', { id, path, hash, replace }),
    copy: (from, to) => call('team_file_copy', { from, to }),
    remove: (path) => call('team_file_remove', { path }),
  },
})

export const codeCheck = createCodeCheck({ sql, api: team.api })

export const PROBLEMS = {
  other_server: 'Gehört zu einem anderen Team-Server. Der Abgleich ruht, deine Kopie bleibt.',
  other_user: 'Gehört zu einem anderen Konto. Der Abgleich ruht, deine Kopie bleibt.',
  unknown_notebook: 'Der Team-Server kennt dieses Notizbuch nicht. Der Abgleich ruht, deine Kopie bleibt.',
  trashed: 'Liegt im Papierkorb. Der Abgleich ruht.',
}

// Stand des Abgleichs in einem Satz
export function teamText(book, offline) {
  if (book.problem) return PROBLEMS[book.problem] ?? book.problem
  const waiting = book.pending ? ` ${book.pending} ${book.pending === 1 ? 'Änderung wartet' : 'Änderungen warten'}.` : ''
  if (offline) return `${offline.replace(/\.$/, '')}.${waiting}`
  if (!book.synced_at) return 'Wird zum ersten Mal abgeglichen.'
  return `Abgeglichen ${new Date(book.synced_at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}.${waiting}`
}

// Gleicht im Hauptfenster ab: kurz nach eigenen Änderungen, sobald der Server etwas Neues meldet und zur Sicherheit alle 5 s
// (ohne Verbindung alle 30 s). Andere Fenster lesen nur den Stand und melden dem Hauptfenster ihre Änderungen.
// Gibt { ready, books: Map(id → Zeile aus team_notebooks und pending), error, problems, sync } zurück
export function useTeam(main, onReport) {
  const [state, setState] = useState({ ready: false, books: new Map(), error: '', problems: [] })
  const report = useRef(onReport)
  report.current = onReport
  const run = useRef(async () => '')
  useEffect(() => {
    let alive = true
    let timer
    let last = ''
    let running = null
    let queued = false
    let count = 0
    let wantAll = false
    const show = async (error, problems) => {
      try {
        const books = await team.list()
        count = books.length
        if (error || problems.length) for (const b of books) b.pending = await team.pending(b.id)
        // Nur bei sichtbarer Änderung neu zeichnen, die Uhrzeit zählt auf die Minute
        const key = JSON.stringify([books.map((b) => ({ ...b, cursor: '', synced_at: b.synced_at?.slice(0, 16) })), error, problems])
        if (alive && key !== last) setState({ ready: true, books: new Map(books.map((b) => [b.id, b])), error, problems })
        last = key
      } catch {
        // Datenbank gerade nicht erreichbar: nächster Lauf
      }
    }
    const once = async () => {
      queued = false
      let error = ''
      let problems = []
      let wait = 5000
      if (main) {
        try {
          const all = wantAll
          wantAll = false
          const r = await team.run({ all })
          problems = r.problems
          if (r.again) wait = 500
          if (alive) report.current(r)
        } catch (e) {
          // Ohne Verbindung und bei Absagen des Servers (4xx) ist nichts kaputt
          if (!e.offline && !(e.status < 500)) note('team', e)
          error = e.message
          wait = 30_000
        }
      }
      await show(error, problems)
      clearTimeout(timer)
      if (alive) timer = setTimeout(() => run.current(), wait)
      return error
    }
    // Läuft schon einer, danach noch einer: sonst fehlt, was gerade erst geändert wurde
    run.current = (all = false) => {
      wantAll ||= all
      if (queued) return running
      queued = true
      const next = (running ?? Promise.resolve()).then(once)
      running = next
      return next
    }
    const now = () => run.current()
    show('', []).then(() => alive && run.current()) // erst zeigen, was hier liegt, dann fragen
    addEventListener('online', now)
    addEventListener('nexora-team', now) // nach der Anmeldung
    // Eigene Änderungen (db.js, gemeinsame Texte) gesammelt ans Hauptfenster melden
    let soon
    const changed = () => {
      if (!count) return
      clearTimeout(soon)
      soon = setTimeout(syncSoon, 400)
    }
    addEventListener('nexora-changed', changed)
    const off = main ? [listen('team-now', (e) => run.current(!!e.payload?.all))] : []
    // Offene Anfrage: der Server antwortet, sobald sich für diese Person etwas ändert
    const watch = async () => {
      for (let tag = null; alive; ) {
        try {
          const next = await team.watch(tag)
          if (tag && next !== tag) run.current()
          tag = next
        } catch {
          tag = null
          await new Promise((r) => setTimeout(r, 15_000))
        }
      }
    }
    if (main) watch()
    return () => {
      alive = false
      clearTimeout(timer)
      clearTimeout(soon)
      removeEventListener('online', now)
      removeEventListener('nexora-team', now)
      removeEventListener('nexora-changed', changed)
      for (const o of off) o.then((f) => f())
    }
  }, [main])
  // Von Hand angestoßen: alles übertragen. Ein Seitenfenster bittet das Hauptfenster darum und wartet, bis nichts mehr offen ist
  const sync = useCallback(async () => {
    if (main) return run.current(true)
    await emit('team-now', { all: true }).catch(() => {})
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 500))
      const left = await Promise.all((await team.list()).map((b) => team.pending(b.id)))
      if (!left.some(Boolean)) break
    }
    return run.current()
  }, [main])
  return { ...state, sync }
}

// Das Hauptfenster gleicht gleich ab
export const syncSoon = () => emit('team-now').catch(() => {})

// ---------- Zuweisen ----------

// Wer in einem Notizbuch zuständig sein kann: Notizbuch → [{ id, name, label }]. Gespeichert, damit die Auswahl auch
// ohne Verbindung geht. Server vor 0.59.0 kennen die Abfrage nicht, dann bleibt es bei freien Namen
const MEMBERS = 'team-mitglieder'
let members = {}
const asked = new Map()
const membersLoaded = getSetting(MEMBERS).then((p) => (members = { ...JSON.parse(p || '{}'), ...members })).catch(() => {})
export const membersOf = (id) => members[id] ?? []

// Höchstens einmal je Minute fragen
export async function refreshMembers(id) {
  await membersLoaded
  if (Date.now() - (asked.get(id) ?? 0) < 60_000) return
  asked.set(id, Date.now())
  try {
    const list = (await team.api('GET', `/api/notebooks/${encodeURIComponent(id)}/members`)).members
    if (JSON.stringify(list) === JSON.stringify(members[id])) return
    members = { ...members, [id]: list }
    await setSetting(MEMBERS, JSON.stringify(members))
  } catch {
    asked.delete(id) // beim nächsten Mal wieder versuchen, bis dahin gilt die gespeicherte Liste
  }
}

// Hauptfenster: Listen aktuell halten, damit auch „@Name“ in der Kurzeingabe trifft, und die von beendeten Notizbüchern löschen
export function useMembers(on, books) {
  const key = [...books.values()].filter((b) => !b.problem && b.level !== 'read').map((b) => b.id).join()
  useEffect(() => {
    if (!on) return
    const ids = key.split(',').filter(Boolean)
    const run = async () => {
      await membersLoaded
      if (Object.keys(members).some((id) => !books.has(id))) {
        members = Object.fromEntries(Object.entries(members).filter(([id]) => books.has(id)))
        await setSetting(MEMBERS, JSON.stringify(members)).catch(() => {})
      }
      for (const id of ids) await refreshMembers(id)
    }
    run()
    const timer = setInterval(run, 10 * 60_000)
    return () => clearInterval(timer)
  }, [on, key]) // eslint-disable-line react-hooks/exhaustive-deps
}

// „Dir zugewiesen“. Den Stand hält das Hauptfenster (Einstellung "team-zugewiesen"), andere Fenster zeigen ihn und geben
// Gesehenes weiter. Was ohne Verbindung gesehen wird, geht beim nächsten Abgleich an den Server.
// onNews(Liste) bei neuen Zuweisungen, nicht für die erste Antwort nach dem Start: die steht nur im Eingang
const ASSIGNED = 'team-zugewiesen'
export function useAssigned(main, onNews) {
  const [state, setState] = useState(EMPTY)
  const now = useRef(null) // null, bis die Einstellung gelesen ist
  const first = useRef(true)
  const news = useRef(onNews)
  news.current = onNews
  const show = useCallback((s) => setState((now.current = s)), [])
  const put = useCallback((s) => {
    if (JSON.stringify(s) === JSON.stringify(now.current)) return
    show(s)
    setSetting(ASSIGNED, JSON.stringify(s)).catch(() => {})
    emit('team-assigned', s).catch(() => {})
  }, [show])
  const send = useCallback(() => {
    const items = (now.current?.seen ?? []).slice(0, 200).map(({ notebook, node, at }) => ({ notebook, node, at }))
    if (items.length) team.api('POST', '/api/notebooks/seen', { items }).catch(() => {})
  }, [])
  const see = useCallback((items) => {
    if (!items.length) return
    if (!main) return emit('team-see', items).catch(() => {})
    put(seeAssigned(now.current ?? EMPTY, items))
    send()
  }, [main, put, send])
  // Antwort des Servers aus dem Abgleich übernehmen
  const take = useCallback((me, list) => {
    if (!now.current || !me) return
    const r = takeAssigned(now.current, list)
    put({ ...r.state, me })
    if (r.news.length && !first.current) news.current(r.news)
    first.current = false
    send()
  }, [put, send])
  useEffect(() => {
    let alive = true
    getSetting(ASSIGNED).then((p) => ({ ...EMPTY, ...JSON.parse(p || '{}') })).catch(() => EMPTY).then((s) => alive && !now.current && show(s))
    const off = main ? listen('team-see', (e) => see(e.payload)) : listen('team-assigned', (e) => show(e.payload))
    return () => {
      alive = false
      off.then((f) => f())
    }
  }, [main, see, show])
  return { list: state.list, me: state.me, see, take }
}

// Diese Seite gemeinsam bearbeiten. live: undefined = wird vorbereitet, null = geht nicht (dann gilt useHolder),
// sonst siehe openLive. before() speichert vorher, was noch aussteht; onReload() lädt die Seite neu
export function useLive(ready, book, node, { before, onSave, onReload }) {
  const [state, setState] = useState({ key: null, live: undefined, writers: [], offline: false })
  const [attempt, setAttempt] = useState(0)
  const cb = useRef()
  cb.current = { before, onSave, onReload }
  const failures = useRef(0)
  const key = !ready ? null : book && !book.problem ? `${book.id}|${node}|${book.level === 'read' ? 'read' : 'edit'}` : ''
  useEffect(() => {
    failures.current = 0
  }, [key])
  useEffect(() => {
    if (!key) return
    const mine = `${key}|${attempt}`
    const [notebook, , level] = key.split('|')
    let alive = true
    let timer
    let live = null
    const set = (values) => alive && setState((s) => (s.key === mine ? { ...s, ...values } : { key: mine, live: undefined, writers: [], offline: false, ...values }))
    // Erst abgleichen, dann neu öffnen. Klappt es mehrmals nicht, gilt der einfache Abgleich
    const again = () => {
      set({ live: undefined })
      syncSoon()
      failures.current++
      timer = setTimeout(() => alive && (cb.current.onReload(), setAttempt((n) => n + 1)), 1500)
    }
    set({ live: undefined })
    ;(async () => {
      await cb.current.before()
      if (!alive) return
      const opened = failures.current > 3 ? null : await openLive({
        sql, api: team.api, texts, notebook, node, level,
        onInfo: (info) => set(info),
        onError: (e) => note('text', e),
        // Die Änderung selbst ist schon unterwegs, darum hier kein eigener Abgleich
        onSave: (md, changed) => alive && cb.current.onSave(md, changed),
        onEnd: (reason) => alive && (reason === 'update' ? set({ live: null }) : again()),
      })
      if (!alive) return opened?.close()
      if (opened === undefined) return again() // gerade frei oder wieder normal geworden
      live = opened
      set({ live })
    })().catch((e) => {
      note('text', e)
      set({ live: null })
    })
    return () => {
      alive = false
      clearTimeout(timer)
      live?.close().catch(() => {})
    }
  }, [key, attempt])
  const reopen = useCallback(() => {
    failures.current = 0
    setAttempt((n) => n + 1)
  }, [])
  const current = state.key === `${key}|${attempt}`
  return { live: key === '' ? null : current ? state.live : undefined, id: `${key}|${attempt}`, writers: current ? state.writers : [], offline: current && state.offline, reopen }
}

const WRITING = 60_000 // so lange nach dem letzten Tippen gilt die Seite als in Arbeit

// Für Seiten ohne gemeinsamen Text (freie Seiten). „Wird bearbeitet von …“: belegt die Seite beim Schreiben und fragt sonst alle 15 s, ob gerade jemand anderes schreibt.
// Gibt [Name oder null, typed()] zurück; typed() bei jeder Textänderung aufrufen
export function useHolder(book, node) {
  const [holder, setHolder] = useState(null)
  const at = useRef(0)
  const ask = useRef(() => {})
  useEffect(() => {
    if (!book) return
    let alive = true
    let held = false
    ask.current = () => {
      const writing = Date.now() - at.current < WRITING
      const release = held && !writing
      held = writing
      // Ohne Verbindung weiterschreiben; gleichzeitige Texte fängt der Abgleich ab
      team.hold(book, node, writing ? {} : release ? { release } : { check: true }).then((r) => alive && setHolder(r.holder), () => alive && setHolder(null))
    }
    ask.current()
    const timer = setInterval(() => ask.current(), 15_000)
    return () => {
      alive = false
      clearInterval(timer)
      if (held) team.hold(book, node, { release: true }).catch(() => {})
      ask.current = () => {}
      at.current = 0
      setHolder(null)
    }
  }, [book, node])
  const typed = useRef(() => {
    const first = Date.now() - at.current >= WRITING
    at.current = Date.now()
    if (first) ask.current()
  }).current
  return [holder, typed]
}
