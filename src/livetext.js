// Eine geöffnete Seite gemeinsam bearbeiten: eigene Änderungen senden, fremde sofort übernehmen, Schreibmarken zeigen.
// Geht auch ohne Verbindung; was fehlt, wird danach übertragen. Parallel dazu läuft der normale Abgleich (teamsync.js):
// er überträgt das Markdown und alles andere. Beide schreiben über textStore.save und merken, wenn der andere schneller war (absorb).
// - Was der Editor beim Öffnen selbst ergänzt (z. B. eine leere Zeile am Ende), bleibt hier, bis wirklich jemand tippt.
// - Sichtbar ist nur, wer schreibt. Wer nur liest, sendet nichts und speichert nichts.
// Ohne Tauri und React, damit die Tests mehrere PCs mit dem echten Server verbinden können
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { isFree } from './free.js'
import { canShare, fromB64, REMOTE, textStore, toB64 } from './teamtext.js'
import { SYNC } from './teamsync.js'

const SEND = 150
const PAUSE = 1000 // speichern, sobald so lange nichts mehr dazukam,
const LATEST = 3000 // beim Weiterschreiben spätestens nach dieser Zeit
const WRITING = 30_000 // so lange nach dem letzten Tippen sehen andere die Schreibmarke
const RENEW = 12_000
const RETRY = 5000
const WAIT = 25_000

// Alle mit mindestens 4,5:1 zu weißer Schrift; dieselbe Person hat überall dieselbe Farbe
const COLORS = ['#0f766e', '#b45309', '#7c3aed', '#be123c', '#1d4ed8', '#4d7c0f', '#a21caf', '#0e7490']
export const colorOf = (user) => COLORS[[...user].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length]

// Gibt null zurück, wenn sich diese Seite nicht gemeinsam bearbeiten lässt, undefined, wenn erst abgeglichen werden muss; sonst { doc, free, awareness, typed, replace, absorb, flush, close }.
// onInfo({ writers: [{ user, name, color }], offline }) bei jeder Änderung, onSave(markdown, geändert) nach jedem Speichern,
// onEnd(Grund) genau einmal, wenn es so nicht weitergeht: replaced | gone | free | access | level | update | reload
export async function openLive({ sql, api, texts, notebook, node, level, onInfo = () => {}, onSave = () => {}, onEnd = () => {}, retry = RETRY }) {
  const store = textStore(sql)
  const session = crypto.randomUUID()
  const mayWrite = level !== 'read'

  const row = await store.load(notebook, node)
  let saved = row?.text() ?? null // zuletzt gespeicherter Stand, null solange es keinen gibt
  if (!row) return null
  // Frei geworden oder wieder normal: das überträgt erst der Abgleich
  const free = isFree(row.body)
  if (saved && isFree(saved.body) !== free) return undefined
  if (!saved && !canShare(row.kind, row.body)) return null
  const [found] = await sql.select('SELECT body, body_rev, gone FROM team_nodes WHERE notebook_id = $1 AND id = $2', [notebook, node])
  const base = found && !found.gone && found.body_rev ? found : null
  let start = saved?.state
  let seed = saved?.seed
  try {
    if (!saved) {
      if (base && isFree(base.body) !== free) return undefined
      if (base && !canShare(row.kind, base.body)) return null
      const first = await texts.seed(base ? base.body : row.body)
      ;({ seed } = first)
      start = first.state
    }
  } catch {
    return null // dieses Markdown ließe sich nicht verlustfrei gemeinsam bearbeiten
  }

  const doc = texts.open(start)
  const awareness = new Awareness(doc)
  let seq = saved?.seq ?? 0 // bis hierhin steckt alles vom Server in doc
  let server = saved?.server ?? new Uint8Array() // was der Server sicher hat
  let outbox = saved?.dirty ? texts.diff(start, server) : null
  let savedBody = saved?.body ?? (base ? base.body : row.body) // nodes.body beim letzten Blick
  let active = !!outbox
  let lastTyped = 0
  let version = 0
  let sentCaret = null
  let offline = false
  let writers = []
  let closing = false
  let ended = false
  let sending = null
  let saving = null
  const timers = {}
  const later = (name, ms, fn) => {
    if (timers[name] || ended) return
    timers[name] = setTimeout(() => {
      timers[name] = null
      fn().catch((e) => console.error('Gemeinsamer Text', e))
    }, ms)
  }
  let waiting = 0 // seit wann etwas auf das Speichern wartet
  function saveSoon() {
    if (ended) return
    waiting ||= Date.now()
    clearTimeout(timers.save)
    timers.save = setTimeout(() => save().catch((e) => console.error('Gemeinsamer Text', e)), Math.max(0, Math.min(PAUSE, waiting + LATEST - Date.now())))
  }
  const tell = () => !ended && onInfo({ writers, offline })
  const add = (update) => (outbox = outbox ? Y.mergeUpdates([outbox, update]) : update)

  function end(reason) {
    if (ended) return
    ended = true
    for (const t of Object.values(timers)) clearTimeout(t)
    clearInterval(renew)
    awareness.destroy()
    if (reason) onEnd(reason)
  }

  doc.on('update', (update, origin) => {
    if (origin !== REMOTE) {
      add(update)
      if (active) later('send', SEND, send)
    }
    if (active || origin === REMOTE) saveSoon()
  })

  // ---------- Speichern ----------

  // Text und Markdown zusammen speichern. War jemand schneller, erst dessen Stand übernehmen
  function save() {
    if (!mayWrite || ended) return Promise.resolve()
    clearTimeout(timers.save)
    return inOrder(async () => {
      waiting = 0
      for (let i = 0; i < 5 && !ended; i++) {
        const body = texts.read(doc)
        // Nichts Neues, oder nur angesehen
        if (body === savedBody && (saved ? !outbox === !saved.dirty && saved.seq === seq : !active)) return onSave(body, false)
        const next = await store.save(notebook, node, savedBody, saved, { seed, state: texts.state(doc), server, seq, body, dirty: !!outbox })
        if (next) {
          const changed = body !== savedBody
          saved = next
          savedBody = body
          return onSave(body, changed)
        }
        await absorb()
      }
    })
  }
  // Speichern und Übernehmen immer nacheinander, sonst übernähmen zwei dieselbe Änderung von außen doppelt
  function inOrder(fn) {
    const next = (saving ?? Promise.resolve()).then(fn)
    saving = next.catch(() => {})
    return next
  }

  // Der Abgleich, ein anderes Fenster oder etwas außerhalb des Editors (z. B. MCP) hat geschrieben
  async function absorb() {
    if (ended) return
    const now = await store.load(notebook, node)
    if (!now) return end('gone')
    if (isFree(now.body) !== free) return end('free')
    if (saved && now.token === saved.token && now.body === savedBody) return // nichts Neues
    const current = now.text()
    if (current ? current.seed !== seed : saved || now.body !== savedBody) return end('reload')
    if (!current) return
    Y.applyUpdate(doc, current.state, REMOTE)
    seq = Math.max(seq, current.seq)
    saved = current
    savedBody = now.body
    if (now.body === current.body || !mayWrite) return
    const next = texts.edit(current.state, now.body)
    active = true
    Y.applyUpdate(doc, texts.diff(next, texts.sv(current.state)), 'outside')
    saved = (await store.save(notebook, node, now.body, current, { ...current, state: next, body: now.body, dirty: true })) ?? current
  }

  // ---------- Verbindung ----------

  const writing = () => mayWrite && Date.now() - lastTyped < WRITING
  const caret = () => (writing() && !closing ? (JSON.parse(JSON.stringify(awareness.getLocalState()?.cursor ?? null)) ?? { anchor: null }) : null)

  const call = (extra) =>
    api('POST', `/api/notebooks/${encodeURIComponent(notebook)}/live`, {
      sync: SYNC, node, session, seed, base: base?.body_rev ?? null, seq, version, sv: toB64(Y.encodeStateVector(doc)), ...extra,
    })

  function take(r) {
    if (ended) return
    offline = false
    if (r.update) Y.applyUpdate(doc, fromB64(r.update), REMOTE)
    seq = Math.max(seq, r.seq)
    version = r.version
    showCarets(r.carets)
    tell()
  }

  function showCarets(list) {
    // Fremde Schreibmarken so eintragen, wie sie die Cursor-Erweiterung von TipTap erwartet
    const seen = new Map(list.map((c) => [parseInt(c.id, 16), { user: { name: c.name, color: colorOf(c.user) }, cursor: c.caret?.anchor ? c.caret : null, id: c.user }]))
    const removed = [...awareness.states.keys()].filter((k) => k !== doc.clientID && !seen.has(k))
    for (const k of removed) (awareness.states.delete(k), awareness.meta.delete(k))
    const added = [...seen.keys()].filter((k) => !awareness.states.has(k))
    for (const [k, state] of seen) (awareness.states.set(k, state), awareness.meta.set(k, { clock: 1, lastUpdated: Date.now() }))
    const change = { added, updated: [...seen.keys()].filter((k) => !added.includes(k)), removed }
    if (seen.size || removed.length) (awareness.emit('change', [change, 'server']), awareness.emit('update', [change, 'server']))
    writers = [...new Map([...seen.values()].map((s) => [s.id, { user: s.id, ...s.user }])).values()]
  }

  // true, wenn es noch einmal versucht werden soll
  function failed(e) {
    if (e.code === 'text_replaced') return end('replaced'), false
    if (['no_access', 'ended', 'unknown_notebook', 'blocked', 'not_invited', 'pending'].includes(e.code)) return end('access'), false
    if (e.code === 'level') return end('level'), false
    if (e.code === 'update_required') return end('update'), false
    if (e.status === 400 || e.status === 413) return end('reload'), false
    // page_gone: noch nicht übertragen (gerade angelegt) oder entfernt; das klärt der Abgleich
    if (e.code !== 'page_gone') offline = true
    version = 0
    showCarets([]) // ob noch jemand schreibt, ist ohne Verbindung unbekannt
    tell()
    return true
  }

  function send() {
    if (ended || !mayWrite) return Promise.resolve()
    sending = (sending ?? Promise.resolve()).then(async () => {
      const mark = caret()
      const moved = JSON.stringify(mark) !== JSON.stringify(sentCaret)
      const update = active ? outbox : null
      if (ended || (!update && !moved)) return
      const have = Y.encodeStateVector(doc)
      // Gibt es den Text auf dem Server noch nicht, braucht er auch den Ausgangsstand
      const full = update && seq === 0 ? texts.state(doc) : update
      if (update) outbox = null
      try {
        const r = await call({ ...(full && { update: toB64(full) }), ...(moved && { caret: mark }) })
        sentCaret = mark
        if (update) server = have
        take(r)
        if (update) saveSoon()
      } catch (e) {
        if (update) outbox = outbox ? Y.mergeUpdates([update, outbox]) : update
        if (failed(e)) later('send', retry, send)
      }
    })
    return sending
  }

  async function listen() {
    while (!ended) {
      try {
        take(await call({ wait: WAIT }))
        if (outbox && active) later('send', SEND, send)
      } catch (e) {
        if (ended || !failed(e)) return
        await new Promise((r) => setTimeout(r, retry))
      }
    }
  }

  awareness.on('change', (_, origin) => {
    if (origin !== 'server' && writing()) later('send', SEND, send)
  })
  // Schreibmarke erneuern, solange geschrieben wird, und danach wegnehmen
  const renew = setInterval(() => {
    if (writing()) sentCaret = undefined
    if (writing() || sentCaret) later('send', 0, send)
  }, RENEW)

  if (saved ? saved.body !== row.body : base && base.body !== row.body) {
    // Hier steht schon etwas anderes, etwa ohne Verbindung geschrieben oder über MCP
    if (saved) await absorb()
    else {
      try {
        const next = texts.edit(start, row.body)
        active = true
        savedBody = row.body
        Y.applyUpdate(doc, texts.diff(next, texts.sv(start)), 'outside')
      } catch {
        end()
        return null
      }
    }
  }
  if (ended) return null
  listen()
  if (outbox && active) later('send', 0, send)

  return {
    doc,
    free, // freie Seite, siehe teamfree.js
    read: texts.readText,
    fill: texts.writeText,
    awareness,
    // Bei jeder Eingabe der Person aufrufen (Tastatur, Einfügen, Ziehen)
    typed() {
      const first = !writing()
      lastTyped = Date.now()
      active = true
      if (first || outbox) later('send', SEND, send)
      saveSoon()
    },
    // Ganzen Text ersetzen (frühere Fassung): als kleinste Änderung, damit Gleichzeitiges bleibt
    async replace(md) {
      lastTyped = Date.now()
      active = true
      texts.write(doc, md, 'replace')
      await save()
    },
    // Markdown von jetzt, auch noch nicht Gespeichertes
    markdown: () => texts.read(doc),
    absorb: () => inOrder(absorb).catch((e) => console.error('Gemeinsamer Text', e)),
    flush: save,
    async close() {
      if (closing) return
      closing = true
      clearTimeout(timers.send)
      clearTimeout(timers.save)
      await save()
      // Letztes senden und die Schreibmarke wegnehmen; ohne Verbindung überträgt es der Abgleich
      if (outbox || sentCaret) await Promise.race([send(), new Promise((r) => setTimeout(r, 2000))])
      await save()
      end()
      doc.destroy()
    },
  }
}
