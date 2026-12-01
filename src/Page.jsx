import { useCallback, useEffect, useRef, useState } from 'react'
import { AppWindow, Article, FileDoc, FilePdf, Printer, ArrowBendDownRight, ArrowSquareIn, ClockCounterClockwise, Copy, DotsThree, FrameCorners, ListChecks, LockSimple, LockSimpleOpen, PencilSimple, PushPin, Stamp, EnvelopeSimple, Star, Trash, WarningCircle } from '@phosphor-icons/react'
import Menu, { MenuItem } from './Menu.jsx'
import { NodeIcon } from './Sidebar.jsx'
import { useApp } from './ctx.js'
import { taskCount, today } from './fields.js'
import { RichText, useMentionInput } from './Mentions.jsx'
import { Cover, IconRow } from './PageHead.jsx'
import History from './History.jsx'
import * as db from './db.js'
import Editor from './Editor.jsx'
import FindBar from './FindBar.jsx'
import FreeCanvas, { LiveFreeCanvas } from './FreeCanvas.jsx'
import { hasInk, isFree, toFlow, toFree } from './free.js'
import { IconButton } from './Sidebar.jsx'
import { PropsPanel } from './Props.jsx'
import Select from './Select.jsx'
import { DateField } from './DatePicker.jsx'
import { LiveTranscript, useLivePage } from './Speech.jsx'
import { useHolder, useLive } from './team.js'

export default function Page({ node, path, autoFocus, onPatch, onSave, onRemove, fields, db: parentDb, onAddOption, flushRef, onWindow, windowed, onFollowUp, onPrint }) {
  const [body, setBody] = useState(null)
  const [loadError, setLoadError] = useState(false)
  const [title, setTitle] = useState(node.title)
  const changeTitle = (value) => {
    setTitle(value)
    onPatch(node.id, { title: value })
    queue({ title: value })
  }
  const mention = useMentionInput(title, changeTitle)
  const [status, setStatus] = useState('saved')
  const [history, setHistory] = useState(false)
  const [latest, setLatest] = useState(null)
  const [reload, setReload] = useState(0)
  // Suchen auf der Seite: { focus: Zähler, initial: markierter Text }
  const article = useRef(null)
  const [find, setFind] = useState(null)
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return
      if (document.querySelector('[role=dialog]')) return // ein Dialog liegt darüber
      e.preventDefault()
      const marked = String(getSelection())
      setFind((f) => ({ focus: (f?.focus ?? 0) + 1, initial: f ? f.initial : marked.length <= 100 && !marked.includes('\n') ? marked : '' }))
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])
  const [menu, setMenu] = useState(null)
  const app = useApp()
  const [checklist, setChecklist] = useState(false)
  const pending = useRef({})
  const timer = useRef()
  const editor = useRef(null)

  // Schreibt gesammelte Änderungen; bei Fehler bleiben sie für den nächsten Versuch liegen
  const savedTitle = useRef(node.title) // Titel vor dem Tippen, für den Verlauf
  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    const fields = pending.current
    if (!Object.keys(fields).length) return
    pending.current = {}
    try {
      await db.update(node.id, fields)
      if ('title' in fields && fields.title !== savedTitle.current) db.renamed(node.id, savedTitle.current, (savedTitle.current = fields.title)).catch(() => {})
      if (!Object.keys(pending.current).length) setStatus('saved')
      if ('body' in fields || 'title' in fields) db.journal('bearbeitet', node.id, fields.title ?? node.title).catch(() => {})
    } catch {
      pending.current = { ...fields, ...pending.current }
      setStatus('error')
    }
  }, [node.id])

  // Team-Notizbuch: nur lesen, oder jemand anderes schreibt gerade
  const book = app.team?.of(node.id)
  const reloadRef = useRef(() => {})
  const wroteRef = useRef(false) // seit dem letzten Speichern selbst geschrieben (gemeinsamer Text)
  const typedAt = useRef(0)
  const { live, id: liveId, writers, offline, reopen } = useLive(app.team?.ready ?? true, ['page', 'row'].includes(node.kind) ? book : null, node.id, {
    before: flush,
    onReload: () => reloadRef.current(),
    onSave: (md, changed) => {
      setLatest(md)
      // Beim Weiterschreiben wird zwischendurch gespeichert. Die Anzeige wechselt erst in der Pause, sonst flackert sie
      if (Date.now() - typedAt.current > 800) setStatus('saved')
      if (changed && wroteRef.current) db.journal('bearbeitet', node.id, savedTitle.current).catch(() => {})
      if (changed && node.kind === 'row') patchTasks(md)
      wroteRef.current = false
    },
  })
  const liveRef = useRef(null)
  liveRef.current = live
  const [holder, typed] = useHolder(live === null && book && book.level !== 'read' && !book.problem ? book.id : null, node.id)
  // Alles speichern: Titel und einfacher Text über flush, gemeinsamer Text selbst
  const saveAll = useCallback(async () => {
    await flush()
    await liveRef.current?.flush()
  }, [flush])
  const readOnly = !!node.locked || book?.level === 'read'
  const fixed = readOnly || !!holder
  const fixedRef = useRef(fixed)
  fixedRef.current = fixed

  const outsideRef = useRef(false) // von außen geändert, während du schreibst: nicht automatisch drüber speichern
  const queue = useCallback((fields) => {
    if ('body' in fields) typed()
    Object.assign(pending.current, fields)
    setStatus('saving')
    clearTimeout(timer.current)
    if (!outsideRef.current) timer.current = setTimeout(flush, 400)
  }, [flush, typed])

  useEffect(() => {
    let alive = true
    db.loadBody(node.id).then((b) => alive && setBody(b), () => alive && setLoadError(true))
    db.touch(node.id).catch(() => {})
    addEventListener('blur', saveAll)
    addEventListener('nexora-quit', saveAll)
    return () => {
      alive = false
      removeEventListener('blur', saveAll)
      removeEventListener('nexora-quit', saveAll)
      flush()
    }
  }, [node.id, flush, saveAll])

  // Besprechung: Während der Aufnahme läuft die Mitschrift statt des Editors mit; danach den fertigen Text laden
  const livePage = useLivePage(node.id)
  const liveVersion = useRef(livePage.version)
  useEffect(() => {
    if (livePage.version === liveVersion.current) return
    liveVersion.current = livePage.version
    if (liveRef.current) return void liveRef.current.absorb()
    db.loadBody(node.id).then((b) => (setBody(b), setLatest(b), setReload((k) => k + 1))).catch(() => {})
  }, [livePage.version, node.id])

  // Änderung über MCP an dieser Seite (Signal aus App.jsx): neu laden; schreibst du gerade darin, erst fragen
  const [outside, setOutside] = useState(false)
  const loadOutside = useCallback(() => {
    clearTimeout(timer.current)
    pending.current = {}
    outsideRef.current = false
    setOutside(false)
    setStatus('saved')
    Promise.all([db.loadBody(node.id), db.allNodes()])
      .then(([b, all]) => {
        const t = all.find((n) => n.id === node.id)?.title
        if (t !== undefined) setTitle((savedTitle.current = t))
        setBody(b)
        setLatest(b)
        setReload((k) => k + 1)
      })
      .catch(() => {})
  }, [node.id])
  reloadRef.current = loadOutside
  const keepMine = () => ((outsideRef.current = false), setOutside(false), flush())
  useEffect(() => {
    const onExtern = (e) => {
      if (e.detail !== node.id || outsideRef.current) return
      // Gemeinsamer Text übernimmt es selbst; der Titel kommt über die Liste aller Einträge
      if (liveRef.current) return void liveRef.current.absorb()
      if (!Object.keys(pending.current).length && (!editor.current?.isFocused || fixedRef.current)) return loadOutside()
      // shortcut: was in den 2 s bis zur Abfrage schon gespeichert wurde, überschreibt die fremde Fassung; wer das braucht, vergleicht updated_at beim Speichern
      outsideRef.current = true
      clearTimeout(timer.current)
      db.snapshot(node.id).catch(() => {})
      setOutside(true)
    }
    addEventListener('nexora-extern', onExtern)
    return () => removeEventListener('nexora-extern', onExtern)
  }, [node.id, loadOutside])

  const onReady = useCallback((e) => (editor.current = e), [])
  // Seitenfenster speichert vor dem Schließen
  if (flushRef) flushRef.current = saveAll

  // Titel von jemand anderem geändert, während die Seite offen ist
  useEffect(() => {
    if (live && !('title' in pending.current) && node.title !== savedTitle.current) setTitle((savedTitle.current = node.title))
  }, [live, node.title])

  // Inhalt ersetzen (alte Fassung, Umwandeln): jetzigen Stand vorher sichern, dann Editor neu aufbauen
  // make(Text von jetzt) gibt den neuen Text zurück
  async function replace(make) {
    try {
      await saveAll()
      await db.snapshot(node.id)
      let next = make(textNow())
      if (live && isFree(next) === live.free) {
        await live.replace(next)
        return true
      }
      if (live) {
        // Wird frei oder wieder normal: erst alles übertragen, dann ersetzen
        await live.close()
        await app.team.sync()
        next = make(await db.loadBody(node.id)) // auch, was andere bis eben geschrieben haben
      }
      await db.update(node.id, { body: next })
      if (live !== null || book) reopen()
      setBody(next)
      setLatest(next)
      setReload((k) => k + 1)
      return true
    } catch {
      setStatus('error')
    }
  }
  const free = live ? live.free : isFree(body)
  // Text von jetzt: ein gemeinsamer Text ist seit dem letzten Speichern vielleicht schon weiter
  const textNow = () => live?.markdown() ?? latest ?? body
  // Lesemodus je Seite: freie Seite (z. B. aus OneNote) als fließender Text, nur zum Lesen; gespeichert bleibt die Anordnung
  const reading = free && node.config?.view === 'fluss'
  const toggleReading = () => (setMenu(null), flush(), onSave(node.id, { config: { ...node.config, view: reading ? null : 'fluss' } }))

  // Fortschritt der Checkliste gleich in Listen und Kanban zeigen (nur bei Änderung)
  function patchTasks(md) {
    const t = taskCount(md)
    if (JSON.stringify(t) !== JSON.stringify(node.tasks ?? null)) onPatch(node.id, { tasks: t })
  }

  return (
    <div className="flex h-full">
    <div className={`h-full min-w-0 flex-1 ${free ? 'overflow-auto' : 'overflow-y-auto'}`}>
      <header className="page-head sticky left-0 top-0 z-10 flex h-12 items-center gap-3 bg-bg/90 px-5 backdrop-blur">
        <nav aria-label="Pfad" className="flex min-w-0 flex-1 items-center gap-1.5 text-muted">
          {path.map((p, i) => (
            <span key={p.id} className="flex min-w-0 items-center gap-1.5">
              {i > 0 && <span className="text-faint">/</span>}
              {i < path.length - 1 ? (
                <button
                  title={p.title || 'Ohne Titel'}
                  onClick={() => app.open(p.id)}
                  onAuxClick={(e) => e.button === 1 && app.openTab(p.id)}
                  className="-mx-1 min-w-0 truncate rounded px-1 hover:bg-hover hover:text-text"
                >
                  {p.title || 'Ohne Titel'}
                </button>
              ) : (
                <span aria-current="page" className="truncate text-text">{p.title || 'Ohne Titel'}</span>
              )}
            </span>
          ))}
        </nav>
        {status === 'error' ? (
          <button onClick={flush} className="flex items-center gap-1.5 rounded-md px-2 py-1 text-danger hover:bg-hover">
            <WarningCircle size={16} /> Nicht gespeichert, erneut versuchen
          </button>
        ) : (
          <span className="text-xs text-faint" aria-live="polite">{status === 'saving' ? 'Speichert …' : offline ? 'Gespeichert, ohne Verbindung' : 'Gespeichert'}</span>
        )}
        {writers.length > 0 && (
          <span className="flex shrink-0 items-center gap-1" aria-label={`Schreibt gerade: ${writers.map((w) => w.name).join(', ')}`} title={`Schreibt gerade: ${writers.map((w) => w.name).join(', ')}`}>
            {writers.slice(0, 3).map((w) => (
              <span key={w.user} style={{ background: w.color }} className="max-w-32 truncate rounded px-1.5 py-0.5 text-xs text-white">{w.name}</span>
            ))}
            {writers.length > 3 && <span className="text-xs text-muted">+{writers.length - 3}</span>}
          </span>
        )}
        <IconButton label={node.favorite ? 'Aus Favoriten entfernen' : 'Zu Favoriten'} onClick={() => onSave(node.id, { favorite: node.favorite ? 0 : 1 })}>
          <Star size={16} weight={node.favorite ? 'fill' : 'regular'} className={node.favorite ? 'text-accent' : ''} />
        </IconButton>
        {node.locked ? <LockSimple size={16} weight="fill" className="text-accent" aria-label="Gesperrt" /> : null}
        {book?.level === 'read' && <span className="rounded bg-hover px-1.5 py-0.5 text-xs text-muted">Nur lesen</span>}
        {node.template ? <span className="rounded bg-accent-soft px-1.5 py-0.5 text-xs text-accent">Vorlage</span> : null}
        {windowed && (
          <IconButton label={windowed.pinned ? 'Nicht mehr im Vordergrund' : 'Immer im Vordergrund'} onClick={windowed.onPin}>
            <PushPin size={16} weight={windowed.pinned ? 'fill' : 'regular'} className={windowed.pinned ? 'text-accent' : ''} />
          </IconButton>
        )}
        <IconButton label="Verlauf" onClick={() => (saveAll(), setHistory(!history))}>
          <ClockCounterClockwise size={16} className={history ? 'text-accent' : ''} />
        </IconButton>
        <IconButton label="Mehr" onClick={(e) => setMenu({ x: e.clientX - 200, y: e.clientY + 12 })}>
          <DotsThree size={18} weight="bold" />
        </IconButton>
        {menu && (
          <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
            {node.kind === 'row' && node.props?.status === 'wartet' && onFollowUp && (
              <MenuItem icon={EnvelopeSimple} onClick={() => (setMenu(null), onFollowUp(node))}>Nachhaken (Mail-Entwurf)</MenuItem>
            )}
            {onPrint && (
              <>
                <MenuItem icon={Printer} onClick={async () => (setMenu(null), await saveAll(), onPrint(node))}>Drucken …</MenuItem>
                <MenuItem icon={FilePdf} onClick={async () => (setMenu(null), await saveAll(), onPrint(node, undefined, 'pdf'))}>Als PDF speichern …</MenuItem>
                <MenuItem icon={FileDoc} onClick={async () => (setMenu(null), await saveAll(), onPrint(node, undefined, 'word'))}>Als Word speichern …</MenuItem>
              </>
            )}
            {onWindow && <MenuItem icon={AppWindow} onClick={() => (saveAll(), setMenu(null), onWindow())}>In eigenem Fenster öffnen</MenuItem>}
            {windowed && <MenuItem icon={ArrowSquareIn} onClick={() => (setMenu(null), windowed.onMain())}>Im Hauptfenster öffnen</MenuItem>}
            {app.pinPage && (
              <MenuItem icon={PushPin} onClick={() => (setMenu(null), app.pinPage(node.id))}>{app.isPinned(node.id) ? 'Reiter lösen' : 'Reiter anpinnen'}</MenuItem>
            )}
            <MenuItem icon={node.locked ? LockSimpleOpen : LockSimple} onClick={() => (flush(), setMenu(null), onSave(node.id, { locked: node.locked ? 0 : 1 }))}>
              {node.locked ? 'Seite entsperren' : 'Seite sperren'}
            </MenuItem>
            {free && (
              <MenuItem icon={reading ? FrameCorners : Article} onClick={toggleReading}>{reading ? 'Original-Anordnung zeigen' : 'Als fließende Seite lesen'}</MenuItem>
            )}
            {node.kind === 'page' && !fixed && body !== null && (
              <MenuItem icon={free ? Article : FrameCorners} onClick={() => (setMenu(null), replace((md) => (isFree(md) !== free ? md : free ? toFlow(md) : toFree(md))))}>
                {free ? `In normale Seite umwandeln${hasInk(latest ?? body) ? ' (Zeichnung entfällt)' : ''}` : 'In freie Seite umwandeln'}
              </MenuItem>
            )}
            {node.kind === 'page' && (
              <MenuItem icon={Stamp} onClick={() => (setMenu(null), onSave(node.id, { template: node.template ? 0 : 1 }))}>
                {node.template ? 'Keine Vorlage mehr' : 'Als Vorlage verwenden'}
              </MenuItem>
            )}
            {/^\s*- \[ \] /m.test(latest ?? body ?? '') && (
              <MenuItem icon={ListChecks} onClick={async () => (setMenu(null), await saveAll(), setChecklist(true))}>Checkliste als LOP-Punkte anlegen</MenuItem>
            )}
            <div className="my-1 border-t border-line" />
            <MenuItem icon={Trash} danger onClick={() => (flush(), setMenu(null), onRemove(node.id))}>In den Papierkorb</MenuItem>
          </Menu>
        )}
      </header>
      {outside && (
        <div role="alert" className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-accent-soft px-3 py-1.5 text-sm">
          <span className="min-w-0 flex-1">Diese Seite wurde gerade von außen geändert, während du schreibst. Die geänderte Fassung liegt auch im Verlauf.</span>
          <button onClick={loadOutside} className="rounded-md px-2 py-0.5 font-medium text-accent hover:bg-hover">Geänderte laden</button>
          <button onClick={keepMine} className="rounded-md px-2 py-0.5 text-muted hover:bg-hover hover:text-text">Meine behalten</button>
        </div>
      )}

      {holder && (
        <p role="status" className="mx-5 mb-2 flex items-center gap-2 rounded-md border border-line bg-hover px-3 py-1.5 text-sm">
          <PencilSimple size={16} className="shrink-0 text-accent" aria-hidden /> Der Text wird gerade von {holder} bearbeitet. Du kannst weiterschreiben, sobald die Seite frei ist.
        </p>
      )}
      {find && <FindBar root={article} focus={find.focus} initial={find.initial} onClose={() => setFind(null)} />}
      <Cover node={node} onSave={onSave} />
      <article ref={article} data-page-id={node.id} className={`${free && !reading ? '' : 'mx-auto max-w-[var(--page)]'} px-6 md:px-12 ${node.cover ? 'pt-4' : 'pt-8'}`}>
        <IconRow node={node} onSave={onSave} />
        <input
          ref={mention.ref}
          autoFocus={autoFocus}
          readOnly={readOnly}
          value={title}
          placeholder="Ohne Titel"
          aria-label="Titel"
          onChange={(e) => (changeTitle(e.target.value), mention.track(e))}
          onSelect={mention.track}
          onBlur={mention.close}
          onKeyDown={(e) => {
            if (mention.keyDown(e)) return
            if (e.key === 'Enter' || e.key === 'ArrowDown') {
              e.preventDefault()
              editor.current?.commands.focus('start')
            }
          }}
          className="mb-2 w-full bg-transparent text-[32px] font-semibold leading-tight tracking-tight outline-none placeholder:text-faint"
        />
        {mention.list}
        <Backlinks id={node.id} />
        <div className="mb-4" />
        {checklist && <ChecklistDialog pageId={node.id} onClose={() => setChecklist(false)} />}
        {node.kind === 'row' && (
          <>
            <PropsPanel fields={fields} row={node} db={parentDb} onProps={(props) => onSave(node.id, { props })} onAddOption={onAddOption} />
            <RowActivity row={node} />
          </>
        )}
        {loadError ? (
          <p className="text-danger">Die Seite konnte nicht geladen werden.</p>
        ) : body === null || live === undefined ? (
          <div aria-hidden className="space-y-3">
            <div className="h-4 w-3/4 rounded bg-hover" />
            <div className="h-4 w-1/2 rounded bg-hover" />
            <div className="h-4 w-2/3 rounded bg-hover" />
          </div>
        ) : reading ? (
          <>
            <p className="mb-4 flex flex-wrap items-center gap-2 rounded-md bg-hover px-3 py-1.5 text-sm text-muted">
              Lesemodus: die Kästen der Seite untereinander.
              <button onClick={toggleReading} className="font-medium text-accent hover:underline">Original-Anordnung zeigen</button>
            </p>
            <Editor key={`fluss${reload}`} markdown={toFlow(latest ?? body)} editable={false} />
          </>
        ) : livePage.live ? (
          <LiveTranscript lines={livePage.lines} loading={livePage.loading} />
        ) : free && live ? (
          <LiveFreeCanvas key={liveId} live={live} editable={!readOnly} onType={() => ((typedAt.current = Date.now()), (wroteRef.current = true), setStatus('saving'))} />
        ) : free ? (
          <FreeCanvas key={reload} body={body} editable={!fixed} onChange={(md) => (setLatest(md), queue({ body: md }))} />
        ) : (
          live ? (
            <Editor
              key={liveId} live={live} editable={!readOnly} onReady={onReady}
              onChange={(_, mine) => {
                if (!mine) return
                typedAt.current = Date.now()
                wroteRef.current = true
                setStatus('saving')
                live.typed()
              }}
            />
          ) : (
            <Editor key={reload} markdown={body} editable={!fixed} onChange={(md) => (setLatest(md), queue({ body: md }), node.kind === 'row' && patchTasks(md))} onReady={onReady} />
          )
        )}
      </article>
    </div>
    {history && <History nodeId={node.id} team={book && !book.problem ? book.id : null} canRestore={!readOnly && !holder} current={latest ?? body ?? ''} onRestore={(v) => replace(() => v.body).then((ok) => ok && setHistory(false))} onClose={() => setHistory(false)} />}
    </div>
  )
}

// Seiten, die hierher verlinken (unter dem Titel)
function Backlinks({ id }) {
  const app = useApp()
  const [ids, setIds] = useState([])
  useEffect(() => {
    db.backlinks(id).then(setIds).catch(() => setIds([]))
  }, [id])
  const pages = ids.map((x) => app.alive.get(x)).filter(Boolean)
  if (!pages.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
      <ArrowBendDownRight size={14} />
      {pages.length === 1 ? '1 Verweis:' : `${pages.length} Verweise:`}
      {pages.map((p) => (
        <button key={p.id} onClick={() => app.open(p.id)} className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-hover hover:text-text">
          <NodeIcon node={p} size={13} /> {p.title || 'Ohne Titel'}
        </button>
      ))}
    </div>
  )
}

// Verlauf je Punkt: Feldänderungen (automatisch) und Kommentare
function RowActivity({ row }) {
  const app = useApp()
  const [items, setItems] = useState([])
  const [text, setText] = useState('')
  const [all, setAll] = useState(false)
  const load = useCallback(() => db.activity(row.id).then(setItems).catch(() => {}), [row.id])
  useEffect(() => {
    load()
    addEventListener('nexora-activity', load)
    return () => removeEventListener('nexora-activity', load)
  }, [load, row.updated_at])

  const changed = () => (load(), app.comments?.refresh())
  const readOnly = app.team?.of(row.id)?.level === 'read'
  async function comment() {
    if (!text.trim()) return
    await db.addActivity(row.id, 'comment', text.trim())
    setText('')
    changed()
  }

  // Eigener Block (Einstellung "kommentare"): Kommentare hervorgehoben oben, darunter der automatische Verlauf
  const block = app.comments?.look.block ?? true
  const notes = block ? items.filter((a) => a.kind === 'comment') : []
  const log = block ? items.filter((a) => a.kind !== 'comment') : items
  const shown = all ? log : log.slice(0, 5)
  const when = (t) => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  return (
    <section aria-label="Verlauf des Punkts" className="mb-8 border-b border-line pb-5">
      {!readOnly && <CommentInput value={text} onChange={setText} onEnter={comment} placeholder="Kommentar schreiben, Enter speichert, Umschalt+Enter neue Zeile" aria-label="Kommentar" className="mb-3" />}
      {notes.length > 0 && (
        <ul aria-label="Kommentare" className="mb-4 space-y-2">
          {notes.map((a) => (
            <li key={a.id} className="rounded-md border-l-2 border-accent bg-accent-soft px-3 py-1.5">
              <time className="block text-xs text-faint">{when(a.created_at)}{a.author && `, ${a.author}`}</time>
              <Comment a={a} rowId={row.id} onChange={changed} />
            </li>
          ))}
        </ul>
      )}
      {notes.length > 0 && <h3 className="mb-1.5 text-xs font-medium text-faint">Verlauf</h3>}
      <ul className="space-y-1.5">
        {shown.map((a) => (
          <li key={a.id} className="flex gap-3 text-sm">
            <time className="w-28 shrink-0 text-xs leading-5 text-faint">{new Date(a.created_at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>
            {a.kind === 'comment' ? <div className="min-w-0 flex-1">{a.author && <span className="text-xs text-faint">{a.author}</span>}<Comment a={a} rowId={row.id} onChange={changed} /></div> : <span className="text-muted">{a.author && `${a.author}: `}{a.text}</span>}
          </li>
        ))}
        <li className="flex gap-3 text-sm">
          <time className="w-28 shrink-0 text-xs leading-5 text-faint">{new Date(row.created_at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>
          <span className="text-muted">Angelegt</span>
        </li>
      </ul>
      {log.length > 5 && (
        <button onClick={() => setAll(!all)} className="mt-2 text-xs text-muted hover:text-text">{all ? 'Weniger zeigen' : `Alle ${log.length} Einträge zeigen`}</button>
      )}
    </section>
  )
}

// Enter speichert, Umschalt+Enter macht eine neue Zeile; wächst bis 8 Zeilen mit; @ schlägt Personen vor
function CommentInput({ value, onChange, onEnter, onEscape, onBlur, className = '', ...rest }) {
  const m = useMentionInput(value, onChange)
  return (
    <>
      <textarea
        {...rest}
        ref={m.ref}
        rows={Math.min(8, value.split('\n').length)}
        value={value}
        onChange={(e) => (onChange(e.target.value), m.track(e))}
        onSelect={m.track}
        onBlur={(e) => (m.close(), onBlur?.(e))}
        onKeyDown={(e) => {
          if (m.keyDown(e)) return
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), onEnter())
          else if (e.key === 'Escape' && onEscape) (e.preventDefault(), e.stopPropagation(), onEscape())
        }}
        className={`block w-full resize-none rounded-md border border-line bg-raised px-3 py-1.5 outline-none placeholder:text-faint focus:border-accent ${className}`}
      />
      {m.list}
    </>
  )
}

// Ein Kommentar; beim Drüberfahren Kopieren, Bearbeiten, Löschen (Rückgängig über den Hinweis)
function Comment({ a, rowId, onChange }) {
  const app = useApp()
  const [draft, setDraft] = useState(null)
  // Enter und das folgende Blur dürfen nur einmal speichern
  const editing = useRef(false)
  // In Team-Notizbüchern: eigene immer, fremde nur mit „Verwalten“ (prüft auch der Server)
  const book = app.team?.of(rowId)
  const mine = !book || (a.author ? book.level === 'manage' : book.level !== 'read')
  const start = () => ((editing.current = true), setDraft(a.text))
  async function finish(keep) {
    if (!editing.current) return
    editing.current = false
    const text = draft.trim()
    setDraft(null)
    if (!keep || !text || text === a.text) return
    await db.editComment(rowId, a, text)
    onChange()
  }
  async function remove() {
    const trace = await db.deleteComment(rowId, a)
    onChange()
    app.notice({ text: 'Kommentar gelöscht.', label: 'Rückgängig', run: () => db.restoreComment(rowId, a, trace).then(onChange) })
  }
  if (draft !== null)
    return <CommentInput autoFocus value={draft} onChange={setDraft} onEnter={() => finish(true)} onEscape={() => finish(false)} onBlur={() => finish(true)} aria-label="Kommentar bearbeiten" className="my-0.5" />
  return (
    <div className="group relative">
      <p className="whitespace-pre-wrap break-words">
        <RichText text={a.text} />
      </p>
      <div className="absolute -top-1 right-0 flex rounded-md bg-raised opacity-0 shadow-[var(--shadow)] group-hover:opacity-100 focus-within:opacity-100">
        <IconButton label="Kommentar kopieren" onClick={() => navigator.clipboard.writeText(a.text).then(() => app.notice('Kommentar kopiert.'))}>
          <Copy size={14} />
        </IconButton>
        {mine && (
          <>
            <IconButton label="Kommentar bearbeiten" onClick={start}>
              <PencilSimple size={14} />
            </IconButton>
            <IconButton label="Kommentar löschen" onClick={remove}>
              <Trash size={14} />
            </IconButton>
          </>
        )}
      </div>
    </div>
  )
}

// Offene Checkpunkte dieser Seite als LOP-Punkte anlegen (Kurzsyntax relativ zum Stichtag)
function ChecklistDialog({ pageId, onClose }) {
  const app = useApp()
  const [list, setList] = useState(app.databases[0]?.id ?? '')
  const [day, setDay] = useState(today())
  const [done, setDone] = useState(null)
  const [busy, setBusy] = useState(false)
  async function run() {
    setBusy(true)
    try {
      setDone(await app.rowsFromChecklist(pageId, list, day))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div role="dialog" aria-label="Checkliste als LOP-Punkte" className="anim-pop mb-6 rounded-lg border border-accent/40 bg-accent-soft/40 p-4">
      {done != null ? (
        <div className="flex items-center gap-3">
          <span className="flex-1">{done} Punkte angelegt.</span>
          <button onClick={() => app.open(list)} className="rounded-md bg-accent px-3 py-1 font-medium text-white dark:text-bg">Liste öffnen</button>
          <button onClick={onClose} className="rounded-md px-2 py-1 text-muted hover:bg-hover">Schließen</button>
        </div>
      ) : (
        <>
          <p className="mb-3 text-sm text-muted">
            Jeder offene Checkpunkt wird ein LOP-Punkt. Kurzsyntax im Punkt gilt ab dem Stichtag: <code>-3</code> = 3 Tage vorher, <code>+2</code> = 2 Tage danach, dazu <code>@Person</code>, <code>#tag</code>, <code>!hoch</code>.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-muted">
              Liste
              <Select value={list} onChange={(e) => setList(e.target.value)} className="rounded-md border border-line bg-raised px-2 py-1 text-sm text-text">
                {app.databases.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
              </Select>
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted">
              Stichtag
              <DateField value={day} onChange={(d) => setDay(d ?? '')} className="rounded-md border border-line bg-raised px-2 py-1 text-sm text-text" />
            </label>
            <button onClick={run} disabled={!list || !day || busy} className="rounded-md bg-accent px-3 py-1.5 font-medium text-white disabled:opacity-50 dark:text-bg">
              {busy ? 'Legt an …' : 'Punkte anlegen'}
            </button>
            <button onClick={onClose} className="rounded-md px-2 py-1.5 text-muted hover:bg-hover">Abbrechen</button>
          </div>
          {!app.databases.length && <p className="mt-2 text-sm text-danger">Es gibt noch keine LOP-Liste.</p>}
        </>
      )}
    </div>
  )
}
