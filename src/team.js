// Team-Notizbücher in der App: verbindet den Abgleich (teamsync.js) mit Datenbank, Server und Dateien.
// Der Token bleibt in Rust (team.rs), das nur die Pfade für Team-Notizbücher zulässt
import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { sql } from './db.js'
import { createTeamSync } from './teamsync.js'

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

export const team = createTeamSync({
  sql,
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
  if (offline) return `Keine Verbindung zum Team-Server: ${offline}.${waiting}`
  if (!book.synced_at) return 'Wird zum ersten Mal abgeglichen.'
  return `Abgeglichen ${new Date(book.synced_at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}.${waiting}`
}

// Gleicht im Hauptfenster alle 5 s ab, ohne Verbindung alle 30 s; andere Fenster lesen nur den Stand.
// Gibt { books: Map(id → Zeile aus team_notebooks und pending), error, problems, sync } zurück
export function useTeam(main, onReport) {
  const [state, setState] = useState({ books: new Map(), error: '', problems: [] })
  const report = useRef(onReport)
  report.current = onReport
  const run = useRef(async () => '')
  useEffect(() => {
    let alive = true
    let timer
    let last = ''
    let running = null
    const once = async () => {
      let error = ''
      let problems = []
      let wait = 5000
      if (main) {
        try {
          const r = await team.run()
          problems = r.problems
          if (r.again) wait = 500
          if (alive) report.current(r)
        } catch (e) {
          error = e.message
          wait = 30_000
        }
      }
      try {
        const books = await team.list()
        if (error || problems.length) for (const b of books) b.pending = await team.pending(b.id)
        // Nur bei sichtbarer Änderung neu zeichnen, die Uhrzeit zählt auf die Minute
        const key = JSON.stringify([books.map((b) => ({ ...b, cursor: '', synced_at: b.synced_at?.slice(0, 16) })), error, problems])
        if (alive && key !== last) setState({ books: new Map(books.map((b) => [b.id, b])), error, problems })
        last = key
      } catch {
        // Datenbank gerade nicht erreichbar: nächster Lauf
      }
      clearTimeout(timer)
      if (alive) timer = setTimeout(() => run.current(), wait)
      return error
    }
    // Läuft schon einer, danach noch einer: sonst fehlt, was gerade erst geändert wurde
    run.current = () => {
      const next = (running ?? Promise.resolve()).then(once)
      running = next
      return next
    }
    const now = () => run.current()
    run.current()
    addEventListener('online', now)
    addEventListener('nexora-team', now) // nach der Anmeldung
    return () => {
      alive = false
      clearTimeout(timer)
      removeEventListener('online', now)
      removeEventListener('nexora-team', now)
    }
  }, [main])
  const sync = useCallback(() => run.current(), [])
  return { ...state, sync }
}

const WRITING = 60_000 // so lange nach dem letzten Tippen gilt die Seite als in Arbeit

// „Wird bearbeitet von …“: belegt die Seite beim Schreiben und fragt sonst alle 15 s, ob gerade jemand anderes schreibt.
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
