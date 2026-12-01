import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AppWindow, ArrowCircleUp, ArrowsLeftRight, FileArrowDown, FileArrowUp, FolderSimplePlus, BookOpenText, Briefcase, ChartBar, House, LockSimpleOpen, ArrowsClockwise, LinkBreak, PlugsConnected, CalendarBlank, CaretRight, CheckSquare, Code, DotsThree, DownloadSimple, Export, FileText, FolderSimple, FrameCorners, GearSix, Lightning, ListChecks, MagnifyingGlass, Notebook, PencilSimple, PencilSimpleLine, Plus,
  Browsers, Compass, LockSimple, Microphone, PushPin, SidebarSimple, Sparkle, Stamp, Star, Table, Timer, Trash, Tray, UsersThree, Warning, Wrench, CloudSlash, Bell, Keyboard,
} from '@phosphor-icons/react'
import Menu, { MenuItem } from './Menu.jsx'
import { NODE_DRAG } from './tabs.js'
import { useApp } from './ctx.js'
import { DEFAULT_LOOK, setLook, useLook } from './theme.js'
import { initials } from './people.js'
import { teamText } from './team.js'
import { treeKey } from './treekeys.js'
import AppIcon from './AppIcon.jsx'

export const COLORS = {
  petrol: '#1b8a94', blau: '#3a6fc4', gruen: '#3f8f4f', gelb: '#c49a1d',
  orange: '#d06a2a', rot: '#c8434b', rosa: '#c4508f', grau: '#7b8487',
}

const CHILD = { notebook: 'section', section: 'page', page: 'page', database: 'row' }
const NEW_LABEL = { notebook: 'Neuer Abschnitt', section: 'Neue Seite', page: 'Neue Unterseite', database: 'Neuer Punkt' }

export function NodeIcon({ node, size = 16 }) {
  if (node.icon) return <span className="w-4 text-center leading-none">{node.icon}</span>
  if (node.kind === 'notebook') return <Notebook size={size} weight="duotone" color={COLORS[node.color] ?? COLORS.petrol} />
  // Abschnitte aus OneNote in ihrer Reiterfarbe (OneNote-Farben sind blass, darum etwas zur Schriftfarbe gemischt)
  if (node.kind === 'section') return node.color ? <FolderSimple size={size} weight="fill" style={{ color: `color-mix(in oklab, ${node.color} 70%, var(--text))` }} /> : <FolderSimple size={size} className="text-muted" />
  if (node.kind === 'database') return <ListChecks size={size} className="text-muted" />
  if (node.kind === 'row') return <CheckSquare size={size} className="text-muted" />
  return <FileText size={size} className="text-muted" />
}

export default function Sidebar({ tree, area, favorites, counts, current, expanded, renaming, actions, warning, onSearch, updates, vaultOpen, onLockVault }) {
  const [menu, setMenu] = useState(null)
  const [importMenu, setImportMenu] = useState(null)
  const templates = useApp()?.templates ?? []
  const team = useApp()?.team

  const openMenu = (e, node) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, node })
  }
  const run = (fn) => () => (setMenu(null), fn())
  const drag = useRef(null)
  const [over, setOver] = useState(null)
  // Tastatur: im Baum ist immer genau ein Eintrag mit Tab erreichbar, darin geht es mit den Pfeiltasten weiter
  const treeRef = useRef(null)
  const [focused, setFocused] = useState(null)
  const visible = []
  const walk = (n, level) => {
    const kids = tree.children(n.id)
    visible.push({ id: n.id, level, foldable: canFold(n, kids), open: expanded.has(n.id) })
    if (expanded.has(n.id)) for (const k of kids) walk(k, level + 1)
  }
  for (const n of tree.roots) walk(n, 1)
  const stop = [focused, current].find((id) => visible.some((v) => v.id === id)) ?? visible[0]?.id
  const itemOf = (id) => treeRef.current?.querySelector(`[data-tree="${CSS.escape(id)}"]`)
  function onTreeKey(e) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.target.closest('input')) return
    const id = e.target.closest('[data-tree]')?.dataset.tree
    const i = visible.findIndex((v) => v.id === id)
    // Auf den kleinen Knöpfen daneben behalten Enter und Leertaste ihre Aufgabe
    if (i < 0 || (e.target.closest('button') && !e.target.closest('[data-tree-title]'))) return
    if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const r = itemOf(id).firstElementChild.getBoundingClientRect()
      return openMenu({ preventDefault: () => e.preventDefault(), stopPropagation: () => e.stopPropagation(), clientX: r.left + 40, clientY: r.bottom }, tree.alive.get(id))
    }
    if (e.shiftKey) return
    const todo = treeKey(e.key, visible, i)
    if (!todo) return
    e.preventDefault()
    if (todo.focus) itemOf(todo.focus)?.focus()
    else if (todo.toggle) actions.toggle(todo.toggle)
    else if (todo.open) actions.open(todo.open)
    else if (todo.rename) actions.startRename(todo.rename)
  }
  const ctx = { tree, expanded, current, renaming, actions, openMenu, drag, over, setOver, stop, setFocused }

  const m = menu?.node
  const look = useLook()
  const [width, setWidth] = useState(null) // während des Ziehens

  // Breite am rechten Rand ziehen; Doppelklick stellt die Standardbreite her
  function resize(e) {
    e.preventDefault()
    const startX = e.clientX
    const start = look.sidebar
    let next = start
    const move = (ev) => setWidth((next = Math.min(440, Math.max(200, Math.round(start + ev.clientX - startX)))))
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      setWidth(null)
      if (next !== start) setLook({ sidebar: next })
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }

  return (
    <aside style={{ width: width ?? look.sidebar }} className="relative flex h-full shrink-0 flex-col border-r border-line bg-side">
      <div
        role="separator"
        aria-label="Breite der Seitenleiste ändern"
        title="Breite ziehen, Doppelklick setzt zurück"
        onPointerDown={resize}
        onDoubleClick={() => setLook({ sidebar: DEFAULT_LOOK.sidebar })}
        className="absolute right-0 top-0 z-20 h-full w-1.5 cursor-col-resize hover:bg-accent/30"
      />
      <div className="flex h-12 items-center gap-2 px-4">
        <AppIcon size={20} />
        <span className="font-semibold tracking-tight">Nexora</span>
        <span className="flex-1" />
        <IconButton label="Einstellungen" onClick={() => actions.open('settings')}>
          <GearSix size={16} />
        </IconButton>
        <IconButton label="Seitenleiste einklappen (Strg+Umschalt+L)" onClick={() => setLook({ sidebarHidden: true })}>
          <SidebarSimple size={16} />
        </IconButton>
      </div>

      <div role="radiogroup" aria-label="Bereich" className="mx-2 mb-2 grid grid-cols-2 gap-0.5 rounded-md bg-hover p-0.5 text-xs">
        {[['arbeit', 'Arbeit', Briefcase], ['privat', 'Privat', House]].map(([id, label, Icon]) => (
          <button
            key={id}
            role="radio"
            aria-checked={area === id}
            onClick={() => actions.setArea(id)}
            className={`flex items-center justify-center gap-1.5 rounded px-2 py-1 ${area === id ? 'bg-raised text-text shadow-sm' : 'text-muted hover:text-text'}`}
          >
            <Icon size={14} weight={area === id ? 'fill' : 'regular'} className={area === id ? 'text-accent' : ''} /> {label}
          </button>
        ))}
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-4">
        <button onClick={onSearch} data-tour="suche" className="mb-1 flex h-[var(--row)] w-full items-center gap-2 rounded-md px-2 text-left text-muted hover:bg-hover hover:text-text">
          <MagnifyingGlass size={16} />
          <span className="flex-1">Suchen</span>
          <kbd className="rounded border border-line px-1 font-sans text-[11px] text-faint">Strg K</kbd>
        </button>
        <ul data-tour="ansichten" className="mb-3">
          {[
            { id: 'today', label: 'Heute', icon: Lightning, count: counts.today },
            { id: 'inbox', label: 'Eingang', icon: Tray, count: counts.inbox },
            { id: 'calendar', label: 'Kalender', icon: CalendarBlank },
            { id: 'journal', label: 'Tagebuch', icon: BookOpenText },
            { id: 'stats', label: 'Statistik', icon: ChartBar },
            { id: 'snippets', label: 'Snippets', icon: Code },
            { id: 'jobs', label: 'Aufgaben', icon: Timer },
            { id: 'meeting', label: 'Besprechung', icon: Microphone, run: actions.meeting },
          ].map((v) => (
            <li key={v.id}>
              <button
                onClick={() => (v.run ? v.run() : actions.open(v.id))}
                onAuxClick={(e) => e.button === 1 && !v.run && actions.openTab(v.id)}
                className={`flex h-[var(--row)] w-full items-center gap-2 rounded-md px-2 text-left ${current === v.id ? 'bg-accent-soft' : 'hover:bg-hover'}`}
              >
                <v.icon size={16} className="text-accent" />
                <span className="flex-1">{v.label}</span>
                {v.count > 0 && <span className="text-xs tabular-nums text-muted">{v.count}</span>}
              </button>
            </li>
          ))}
        </ul>

        {favorites.length > 0 && (
          <>
            <Heading>Favoriten</Heading>
            <ul className="mb-3">
              {favorites.map((n) => (
                <li key={n.id}>
                  <button
                    onClick={() => actions.open(n.id)}
                    onAuxClick={(e) => e.button === 1 && actions.openTab(n.id)}
                    className={`flex h-[var(--row)] w-full items-center gap-2 rounded-md px-2 text-left ${current === n.id ? 'bg-accent-soft' : 'hover:bg-hover'}`}
                  >
                    <NodeIcon node={n} />
                    <span className="truncate">{n.title || 'Ohne Titel'}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        <Heading
          action={
            <span className="flex gap-0.5">
              <IconButton
                label="Importieren (Nexora, Obsidian, Notion)"
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  setImportMenu({ x: r.left, y: r.bottom + 4 })
                }}
              >
                <FileArrowDown size={14} />
              </IconButton>
              <IconButton label="OneNote-Notizbuch verbinden" onClick={actions.oneNoteDialog}><PlugsConnected size={14} /></IconButton>
              <IconButton label="Neues Notizbuch" onClick={() => actions.add('notebook', null)}><Plus size={14} /></IconButton>
            </span>
          }
        >
          Notizbücher
        </Heading>
        {tree.roots.length ? (
          <ul ref={treeRef} role="tree" aria-label="Notizbücher" data-tour="baum" onKeyDown={onTreeKey}>
            {tree.roots.map((n) => <Row key={n.id} node={n} depth={0} ctx={ctx} />)}
          </ul>
        ) : (
          <button onClick={() => actions.add('notebook', null)} data-tour="baum" className="w-full rounded-md px-2 py-2 text-left text-muted hover:bg-hover">
            Erstes Notizbuch anlegen
          </button>
        )}
      </nav>

      <div className="border-t border-line p-2">
        {updates.found && (
          <button
            onClick={updates.install}
            disabled={updates.busy}
            className="mb-1 flex w-full items-center gap-2 rounded-md bg-accent-soft px-2 py-1.5 text-left text-xs hover:bg-hover disabled:opacity-60"
          >
            <ArrowCircleUp size={16} className="shrink-0 text-accent" />
            {updates.busy ? `Version ${updates.found.version} wird installiert …` : `Version ${updates.found.version} jetzt installieren (sonst beim nächsten Start)`}
          </button>
        )}
        {warning && (
          <button onClick={() => actions.open('settings')} className="mb-1 flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger hover:bg-hover">
            <Warning size={16} className="mt-px shrink-0" /> {warning}
          </button>
        )}
        {vaultOpen && (
          <button onClick={onLockVault} title="Tresor jetzt sperren" className="mb-1 flex h-[var(--row)] w-full items-center gap-2 rounded-md px-2 text-accent hover:bg-hover">
            <LockSimpleOpen size={16} /> Tresor offen, sperren
          </button>
        )}
        <UserButton current={current} actions={actions} />
      </div>

      {menu && (
        <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {m.kind === 'page' && <MenuItem icon={AppWindow} onClick={run(() => actions.openWindow(m.id))}>In eigenem Fenster öffnen</MenuItem>}
          <MenuItem icon={Plus} onClick={run(() => actions.add(CHILD[m.kind], m.id))}>{NEW_LABEL[m.kind]}</MenuItem>
          {m.kind === 'section' && <MenuItem icon={FolderSimplePlus} onClick={run(() => actions.add('section', m.id))}>Neuer Abschnitt darin</MenuItem>}
          {m.kind === 'notebook' && <MenuItem icon={FileText} onClick={run(() => actions.add('page', m.id))}>Neue Seite (ohne Abschnitt)</MenuItem>}
          {['notebook', 'section', 'page'].includes(m.kind) && (
            <>
              <MenuItem icon={FrameCorners} onClick={run(() => actions.add('page', m.id, 'frei'))}>Neue freie Seite</MenuItem>
              <MenuItem icon={ListChecks} onClick={run(() => actions.add('database', m.id, 'lop'))}>Neue LOP-Liste</MenuItem>
              <MenuItem icon={Table} onClick={run(() => actions.add('database', m.id))}>Neue leere Liste</MenuItem>
              {templates.length > 0 && (
                <>
                  <div className="px-2 pb-0.5 pt-2 text-xs text-faint">Neue Seite aus Vorlage</div>
                  {templates.slice(0, 10).map((t) => (
                    <MenuItem key={t.id} icon={Stamp} onClick={run(() => actions.fromTemplate(t.id, m.id))}>
                      {t.icon ? `${t.icon} ` : ''}{t.title || 'Ohne Titel'}
                    </MenuItem>
                  ))}
                </>
              )}
            </>
          )}
          {['notebook', 'section', 'page'].includes(m.kind) && (
            <MenuItem icon={DownloadSimple} onClick={run(() => actions.importFiles(m.id))}>Textdateien importieren …</MenuItem>
          )}
          {m.kind === 'notebook' && <MenuItem icon={FileArrowUp} onClick={run(() => actions.exportNexora(m.id))}>Als Nexora-Datei speichern …</MenuItem>}
          <MenuItem icon={Export} onClick={run(() => actions.exportTree([m.id]))}>Als Markdown exportieren …</MenuItem>
          <MenuItem icon={Export} onClick={run(() => actions.exportTree([m.id], false, 'obsidian'))}>Für Obsidian exportieren …</MenuItem>
          <MenuItem icon={Export} onClick={run(() => actions.exportTree([m.id], false, 'notion'))}>Für Notion exportieren (Zip) …</MenuItem>
          <MenuItem icon={PencilSimple} onClick={run(() => actions.startRename(m.id))}>Umbenennen</MenuItem>
          <MenuItem icon={Star} onClick={run(() => actions.save(m.id, { favorite: m.favorite ? 0 : 1 }))}>
            {m.favorite ? 'Aus Favoriten entfernen' : 'Zu Favoriten'}
          </MenuItem>
          <MenuItem icon={Browsers} onClick={run(() => actions.openTab(m.id))}>In neuem Reiter öffnen</MenuItem>
          <MenuItem icon={PushPin} onClick={run(() => actions.pinPage(m.id))}>{actions.isPinned(m.id) ? 'Reiter lösen' : 'Als Reiter anpinnen'}</MenuItem>
          {m.kind === 'notebook' && m.area !== 'privat' && <MenuItem icon={UsersThree} onClick={run(() => actions.share(m.id))}>Teilen …</MenuItem>}
          {m.kind === 'notebook' && !team?.books.has(m.id) && (
            <MenuItem icon={ArrowsLeftRight} onClick={run(() => actions.moveArea(m.id))}>{m.area === 'privat' ? 'In den Bereich Arbeit' : 'In den Bereich Privat'}</MenuItem>
          )}
          {m.kind === 'notebook' && m.config?.onenote && (
            <>
              <MenuItem icon={ArrowsClockwise} onClick={run(() => actions.oneNoteSync(m.id))}>Mit OneNote abgleichen</MenuItem>
              <MenuItem icon={PencilSimpleLine} onClick={run(() => actions.oneNoteWrite(m.id, !m.config.onenote.write))}>
                {m.config.onenote.write ? 'Nicht mehr nach OneNote schreiben' : 'Änderungen nach OneNote schreiben'}
              </MenuItem>
              <MenuItem icon={LinkBreak} onClick={run(() => actions.oneNoteUnlink(m.id))}>OneNote-Verbindung lösen</MenuItem>
            </>
          )}
          {m.kind === 'notebook' &&
            !m.config?.onenote &&
            !team?.books.has(m.id) &&
            (m.config?.obsidian?.root ? (
              <MenuItem icon={LinkBreak} onClick={run(() => actions.disconnectVault(m.id))}>Obsidian-Verbindung lösen</MenuItem>
            ) : (
              <MenuItem icon={FolderSimple} onClick={run(() => actions.connectVault(m.id))}>Mit Obsidian-Ordner verbinden …</MenuItem>
            ))}
          {m.kind === 'notebook' && (
            <div className="flex gap-1.5 px-2 py-2" role="group" aria-label="Farbe">
              {Object.entries(COLORS).map(([name, hex]) => (
                <button
                  key={name}
                  aria-label={`Farbe ${name}`}
                  onClick={run(() => actions.save(m.id, { color: name }))}
                  style={{ background: hex }}
                  className={`size-4 rounded-full ${(m.color ?? 'petrol') === name ? 'ring-2 ring-text ring-offset-1 ring-offset-raised' : ''}`}
                />
              ))}
            </div>
          )}
          <div className="my-1 border-t border-line" />
          <MenuItem icon={Trash} danger onClick={run(() => actions.remove(m.id))}>In den Papierkorb</MenuItem>
        </Menu>
      )}
      {importMenu && (
        <Menu x={importMenu.x} y={importMenu.y} onClose={() => setImportMenu(null)}>
          <MenuItem icon={FileArrowDown} onClick={() => (setImportMenu(null), actions.importNexora())}>Nexora-Datei …</MenuItem>
          <MenuItem icon={FolderSimple} onClick={() => (setImportMenu(null), actions.importForeign('obsidian'))}>Obsidian-Vault (Ordner) …</MenuItem>
          <MenuItem icon={ArrowsClockwise} onClick={() => (setImportMenu(null), actions.connectVault())}>Obsidian-Vault verbinden (laufend abgleichen) …</MenuItem>
          <MenuItem icon={DownloadSimple} onClick={() => (setImportMenu(null), actions.importForeign('notion'))}>Notion-Export (Zip, Markdown &amp; CSV) …</MenuItem>
        </Menu>
      )}
    </aside>
  )
}

const canFold = (node, kids) => kids.length > 0 || node.kind === 'notebook' || node.kind === 'section'

function Row({ node, depth, ctx }) {
  const { tree, expanded, current, renaming, actions, openMenu, drag, over, setOver, stop, setFocused } = ctx
  // Nach dem Umbenennen zurück auf den Eintrag, sonst ginge der Fokus verloren
  const item = useRef(null)
  const wasRenaming = useRef(false)
  useEffect(() => {
    if (wasRenaming.current && renaming !== node.id && document.activeElement === document.body) item.current?.focus()
    wasRenaming.current = renaming === node.id
  }, [renaming, node.id])
  const kids = tree.children(node.id)
  const open = expanded.has(node.id)
  const foldable = canFold(node, kids)
  const active = current === node.id
  const mark = over?.id === node.id ? over.zone : null

  // Oberes/unteres Drittel: davor/danach einsortieren, Mitte: hinein
  const zoneAt = (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    const y = (e.clientY - r.top) / r.height
    return y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'inside'
  }

  return (
    <li
      ref={item} role="treeitem" data-tree={node.id} tabIndex={stop === node.id ? 0 : -1}
      aria-level={depth + 1} aria-expanded={foldable ? open : undefined} aria-selected={active} aria-label={node.title || 'Ohne Titel'}
      onFocus={(e) => e.target.closest('[data-tree]') === e.currentTarget && setFocused(node.id)}
      className="outline-none [&:focus-visible>div]:outline-2 [&:focus-visible>div]:-outline-offset-2 [&:focus-visible>div]:outline-accent"
    >
      <div
        draggable={renaming !== node.id}
        onDragStart={(e) => {
          drag.current = node.id
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.title)
          e.dataTransfer.setData(NODE_DRAG, node.id)
        }}
        onDragEnd={() => ((drag.current = null), setOver(null))}
        onDragOver={(e) => {
          // Dateien aus dem Explorer: nur in Abschnitte und Seiten importieren
          if (!drag.current && e.dataTransfer.types.includes('Files')) {
            const ok = node.kind === 'section' || node.kind === 'page'
            if (ok) e.preventDefault()
            if (mark !== (ok ? 'inside' : null)) setOver(ok ? { id: node.id, zone: 'inside' } : null)
            return
          }
          if (!drag.current) return
          const zone = zoneAt(e)
          const ok = actions.canMove(drag.current, node.id, zone)
          if (ok) e.preventDefault()
          if (mark !== (ok ? zone : null)) setOver(ok ? { id: node.id, zone } : null)
        }}
        onDragLeave={() => mark && setOver(null)}
        onDrop={(e) => {
          e.preventDefault()
          if (drag.current) actions.move(drag.current, node.id, zoneAt(e))
          else if (e.dataTransfer.files.length) actions.importFiles(node.id, [...e.dataTransfer.files])
          drag.current = null
          setOver(null)
        }}
        onContextMenu={(e) => openMenu(e, node)}
        style={{ paddingLeft: 6 + depth * 14 }}
        className={`group flex h-[var(--row)] items-center gap-1 rounded-md pr-1 ${active || mark === 'inside' ? 'bg-accent-soft text-text' : 'hover:bg-hover'} ${mark === 'before' ? 'shadow-[inset_0_2px_0_var(--accent)]' : mark === 'after' ? 'shadow-[inset_0_-2px_0_var(--accent)]' : ''}`}
      >
        <button
          tabIndex={-1}
          aria-label={open ? 'Zuklappen' : 'Aufklappen'}
          onClick={() => actions.toggle(node.id)}
          className={`grid size-4 shrink-0 place-items-center rounded text-faint hover:text-text ${foldable ? '' : 'invisible'}`}
        >
          <CaretRight size={11} weight="bold" className={`transition-transform ${open ? 'rotate-90' : ''}`} />
        </button>
        {renaming === node.id ? (
          <RenameInput node={node} onDone={(title) => actions.rename(node.id, title)} />
        ) : (
          <button
            tabIndex={-1}
            data-tree-title
            onClick={() => actions.open(node.id)}
            onAuxClick={(e) => e.button === 1 && actions.openTab(node.id)} // Mittelklick: neuer Reiter
            onDoubleClick={() => actions.startRename(node.id)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <NodeIcon node={node} />
            <span className={`truncate ${node.kind === 'notebook' ? 'font-medium' : ''} ${node.title ? '' : 'text-faint'}`}>
              {node.title || 'Ohne Titel'}
            </span>
            <OneNoteMark node={node} />
            <TeamMark node={node} />
          </button>
        )}
        <span className="hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
          {node.kind === 'notebook' && node.config?.onenote?.id && (
            <IconButton label="Mit OneNote abgleichen" onClick={() => actions.oneNoteSync(node.id)}>
              <ArrowsClockwise size={14} />
            </IconButton>
          )}
          <IconButton label={NEW_LABEL[node.kind]} onClick={() => actions.add(CHILD[node.kind], node.id)}>
            <Plus size={14} />
          </IconButton>
          <IconButton label="Mehr" onClick={(e) => openMenu(e, node)}>
            <DotsThree size={16} weight="bold" />
          </IconButton>
        </span>
      </div>
      {open && kids.length > 0 && (
        <ul role="group" className="anim-tree">
          {kids.map((k) => <Row key={k.id} node={k} depth={depth + 1} ctx={ctx} />)}
        </ul>
      )}
    </li>
  )
}

function Heading({ children, action }) {
  return (
    <div className="flex h-8 items-center justify-between px-2 pt-2 text-xs font-medium text-faint">
      {children}
      {action}
    </div>
  )
}

// Eingeklappte Seitenleiste: schmale Leiste mit dem Nötigsten
export function Rail({ current, counts, actions, onSearch }) {
  const item = (label, Icon, run, active, count) => (
    <button key={label} aria-label={label} title={label} onClick={run} className={`relative grid size-8 place-items-center rounded-md ${active ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-hover hover:text-text'}`}>
      <Icon size={17} />
      {count > 0 && <span className="absolute -right-0.5 -top-0.5 rounded-full bg-accent px-1 text-[10px] leading-4 text-white dark:text-bg">{count}</span>}
    </button>
  )
  return (
    <aside className="flex h-full w-11 shrink-0 flex-col items-center gap-1 border-r border-line bg-side py-2">
      {item('Seitenleiste zeigen (Strg+Umschalt+L)', SidebarSimple, () => setLook({ sidebarHidden: false }))}
      <span className="my-1 h-px w-6 bg-line" />
      {item('Suchen (Strg+K)', MagnifyingGlass, onSearch)}
      {item('Heute', Lightning, () => actions.open('today'), current === 'today', counts.today)}
      {item('Eingang', Tray, () => actions.open('inbox'), current === 'inbox', counts.inbox)}
      {item('Kalender', CalendarBlank, () => actions.open('calendar'), current === 'calendar')}
      <span className="flex-1" />
      {item('Einstellungen', GearSix, () => actions.open('settings'), current === 'settings')}
    </aside>
  )
}

// Benutzer-Anzeige unten: Klick oder Rechtsklick öffnet Neuigkeiten, Papierkorb, Einstellungen, Update-Suche
function UserButton({ current, actions }) {
  const profile = useApp()?.profile ?? { name: '' }
  const [menu, setMenu] = useState(null)
  const close = useCallback(() => setMenu(null), [])
  const open = (e) => {
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    setMenu({ x: r.left, y: r.top - 282 }) // darüber; Menu schiebt es sonst ins Fenster
  }
  const run = (fn) => () => (close(), fn())
  return (
    <>
      <button
        onClick={open}
        onContextMenu={open}
        aria-haspopup="menu"
        aria-label={`${profile.name || 'Benutzer'}: Neuigkeiten, Papierkorb, Einstellungen`}
        data-tour="benutzer"
        className={`flex h-9 w-full items-center gap-2 rounded-md px-2 text-left ${current === 'trash' || menu ? 'bg-accent-soft' : 'hover:bg-hover'}`}
      >
        <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full text-[10px] font-semibold text-white" style={{ background: COLORS[profile.color] ?? COLORS.petrol }}>
          {initials(profile.name || '?')}
        </span>
        <span className="min-w-0 flex-1 truncate">{profile.name}</span>
        <DotsThree size={16} className="shrink-0 text-faint" />
      </button>
      {menu && (
        <Menu x={menu.x} y={menu.y} onClose={close}>
          <MenuItem icon={Sparkle} onClick={run(actions.showNews)}>Neuigkeiten</MenuItem>
          <MenuItem icon={Bell} onClick={run(actions.showNotices)}>Letzte Meldungen</MenuItem>
          <MenuItem icon={Keyboard} onClick={run(actions.showShortcuts)}>Tastenkürzel</MenuItem>
          <MenuItem icon={Trash} onClick={run(() => actions.open('trash'))}>Papierkorb</MenuItem>
          <MenuItem icon={GearSix} onClick={run(() => actions.open('settings'))}>Einstellungen</MenuItem>
          <MenuItem icon={ArrowsClockwise} onClick={run(actions.checkUpdates)}>Nach Updates suchen</MenuItem>
          <MenuItem icon={Wrench} onClick={run(actions.startSetup)}>Einrichtung …</MenuItem>
          <MenuItem icon={Compass} onClick={run(actions.startTour)}>Rundgang</MenuItem>
        </Menu>
      )}
    </>
  )
}

// Stand bei OneNote: am verbundenen Notizbuch wann zuletzt abgeglichen (dreht sich während des Abgleichs),
// an kennwortgeschützten Abschnitten ein Schloss; mit Obsidian verbundene Notizbücher zeigen dasselbe Zeichen
const ago = (iso) => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60e3)
  return min < 1 ? 'gerade eben' : min < 60 ? `vor ${min} Min.` : min < 24 * 60 ? `vor ${Math.round(min / 60)} Std.` : new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })
}
// Team-Notizbuch: mit wem, Stand des Abgleichs, ohne Verbindung oder mit Störung ein anderes Zeichen
function TeamMark({ node }) {
  const team = useApp()?.team
  const book = team?.books.get(node.id)
  if (!book) return null
  const bad = book.problem || team.problems.some((p) => p.id === node.id)
  const title = `Team-Notizbuch${book.is_owner ? '' : ` von ${book.owner || 'unbekannt'}`}${book.level === 'read' ? ', nur lesen' : ''}. ${teamText(book, team.error)}${bad && !book.problem ? ' Es gibt eine Störung, mehr unter „Teilen …“.' : ''}`
  const Icon = bad ? Warning : team.error ? CloudSlash : UsersThree
  return (
    <span title={title} aria-label={title} className={`ml-auto shrink-0 ${bad ? 'text-danger' : 'text-faint'}`}>
      <Icon size={13} />
    </span>
  )
}
function OneNoteMark({ node }) {
  const run = useApp()?.oneNoteRun
  const one = node.config?.onenote
  const vault = node.kind === 'notebook' && node.config?.obsidian?.root
  if (vault)
    return (
      <span title={`Mit Obsidian-Ordner verbunden, gleicht laufend ab: ${vault}`} aria-label="Mit Obsidian-Ordner verbunden" className="ml-auto shrink-0 text-faint">
        <ArrowsClockwise size={12} />
      </span>
    )
  if (!one?.id) return null
  if (node.kind === 'section' && one.locked) return <LockSimple size={12} className="shrink-0 text-faint" aria-label="In OneNote kennwortgeschützt, nicht übernommen" />
  if (node.kind !== 'notebook') return null
  const busy = run?.id === node.id && !run.finished
  const title = (busy ? 'OneNote wird abgeglichen …' : one.synced ? `Mit OneNote verbunden, abgeglichen ${ago(one.synced)}` : 'Mit OneNote verbunden') + (one.write ? ', schreibt Änderungen zurück' : '')
  return (
    <span title={title} aria-label={title} className="ml-auto shrink-0 text-faint">
      <ArrowsClockwise size={12} className={busy ? 'animate-spin text-accent' : ''} />
    </span>
  )
}

export function IconButton({ label, onClick, children }) {
  return (
    <button
      aria-label={label}
      title={label}
      onClick={(e) => (e.stopPropagation(), onClick(e))}
      className="grid size-6 place-items-center rounded-md text-muted hover:bg-hover hover:text-text"
    >
      {children}
    </button>
  )
}

function RenameInput({ node, onDone }) {
  const [value, setValue] = useState(node.title)
  const done = useRef(false)
  // Enter/Escape lösen beim Entfernen noch ein blur aus; nur das erste zählt
  const finish = (title) => !done.current && ((done.current = true), onDone(title))
  return (
    <input
      autoFocus
      value={value}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(value)
        if (e.key === 'Escape') finish(node.title)
      }}
      aria-label="Name"
      className="min-w-0 flex-1 rounded border border-accent bg-raised px-1.5 py-0.5 outline-none"
    />
  )
}
