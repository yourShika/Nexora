import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowSquareOut, ArrowsDownUp, CalendarBlank, ChartBarHorizontal, DotsSixVertical, Kanban, ListBullets, MagicWand, Plus, SlidersHorizontal, SortAscending, SortDescending, Table, X } from '@phosphor-icons/react'
import { Chip, FieldEditor, FieldValue } from './Props.jsx'
import { CommentCount, LastComment, Progress, QuickAdd, RowItem } from './Rows.jsx'
import { ConfirmButton } from './Overview.jsx'
import BulkBar from './Bulk.jsx'
import { bulkChanges, bulkLabel, markKey, pick } from './bulk.js'
import { useApp } from './ctx.js'
import { rowWindow } from './rowwindow.js'
import RulesPanel from './Rules.jsx'
import { Cover, IconRow } from './PageHead.jsx'
import CalendarView from './Calendar.jsx'
import TimelineView from './Timeline.jsx'
import { TYPES, between, headSort, isDone, newId, sortRows, sortsOf, statusField } from './fields.js'
import { ChipColor } from './ColorPicker.jsx'
import Menu, { MenuItem } from './Menu.jsx'
import Select from './Select.jsx'
import { useMentionInput } from './Mentions.jsx'

const TITLE = { id: 'title', name: 'Titel', type: 'title' }
// Startbreiten in Pixeln; gezogene Breiten stehen je Liste in config.widths
const COL_WIDTH = { title: 320, nr: 80, status: 112, select: 112, date: 132, person: 112, checkbox: 64, multi: 160, text: 160, link: 160 }
const MIN_COL = 48

// Eigene Reihenfolge per Ziehen (nur ohne Spalten-Sortierung): neuer Sortierwert zwischen den Nachbarn
function useRowDrag(rows, onRow, enabled) {
  const [over, setOver] = useState(null) // { id, zone: 'before' | 'after' }
  const dragging = useRef(null)
  const zoneOf = (e) => {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientY - r.top < r.height / 2 ? 'before' : 'after'
  }
  return {
    enabled,
    handle: (row) =>
      enabled
        ? {
            draggable: true,
            onDragStart: (e) => {
              dragging.current = row.id
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('application/x-nexora-row', row.id)
            },
            onDragEnd: () => ((dragging.current = null), setOver(null)),
          }
        : {},
    target: (row) =>
      enabled
        ? {
            onDragOver: (e) => {
              if (!dragging.current || dragging.current === row.id) return
              e.preventDefault()
              const zone = zoneOf(e)
              if (over?.id !== row.id || over.zone !== zone) setOver({ id: row.id, zone })
            },
            onDrop: (e) => {
              e.preventDefault()
              const id = dragging.current
              const zone = zoneOf(e)
              dragging.current = null
              setOver(null)
              if (!id || id === row.id) return
              const list = rows.filter((r) => r.id !== id)
              const i = list.findIndex((r) => r.id === row.id)
              const [prev, next] = zone === 'before' ? [list[i - 1], list[i]] : [list[i], list[i + 1]]
              onRow(id, { sort: between(prev?.sort, next?.sort) })
            },
          }
        : {},
    mark: (row) => (over?.id !== row.id ? '' : over.zone === 'before' ? 'shadow-[inset_0_2px_0_var(--accent)]' : 'shadow-[inset_0_-2px_0_var(--accent)]'),
  }
}

// Auswahl zum gemeinsamen Ändern in Tabelle und Board, nicht in Listen nur zum Lesen. Was nicht mehr zu sehen ist
// (gefiltert, gelöscht, erledigt), zählt nie mit: sonst würde etwas Unsichtbares geändert
// box: Bereich der Ansicht. Esc hebt die Auswahl auf, Strg+A wählt alles Angezeigte, wenn der Fokus dort oder nirgends ist
function useMarks(db, rows, box) {
  const canPick = useApp()?.team?.of(db.id)?.level !== 'read'
  const [marked, setMarked] = useState(new Set())
  const lastPick = useRef(null)
  const picked = canPick ? rows.filter((r) => marked.has(r.id)) : []
  useEffect(() => {
    if (picked.length !== marked.size) setMarked(new Set(picked.map((r) => r.id)))
  }, [rows, canPick])
  const keys = useRef()
  keys.current = (e) => {
    const el = box.current
    const inside = !!el?.offsetParent && (e.target === document.body || el.contains(e.target))
    const what = markKey(e, { inside, count: canPick ? rows.length : 0, any: marked.size > 0 })
    if (!what) return
    e.preventDefault() // Esc beendet dann nicht auch den Fokus-Modus, Strg+A markiert nicht den Text der Seite
    setMarked(what === 'all' ? new Set(rows.map((r) => r.id)) : new Set())
  }
  useEffect(() => {
    const on = (e) => keys.current(e)
    addEventListener('keydown', on)
    return () => removeEventListener('keydown', on)
  }, [])
  return {
    canPick, picked, marked,
    clear: () => setMarked(new Set()),
    all: () => setMarked(new Set(picked.length === rows.length ? [] : rows.map((r) => r.id))),
    // order: Reihenfolge für Umschalt, im Board die eigene Spalte
    toggle(id, range, order = rows) {
      const last = lastPick.current // vorher merken: React ruft die Funktion in setMarked erst später auf
      lastPick.current = id
      setMarked((m) => pick(m, order.map((r) => r.id), id, { last, range }))
    },
  }
}
// Große Tabellen zeichnen nur, was zu sehen ist (rowwindow.js). Kleinere wie bisher alles: dort kostet es nichts
const WINDOW_FROM = 200
function useTableWindow(rows, body) {
  const heights = useRef(new Map()) // Kennung → gemessene Höhe
  const [view, setView] = useState({ top: 0, bottom: 1500 })
  const on = rows.length > WINDOW_FROM
  useEffect(() => {
    const scroller = on && body.current?.closest('[data-scroll]')
    if (!scroller) return
    let frame = 0
    const update = () => {
      frame = 0
      const top = scroller.getBoundingClientRect().top - body.current.getBoundingClientRect().top
      const h = scroller.clientHeight
      setView((v) => (Math.abs(v.top - top) < 100 && v.bottom - v.top === h ? v : { top, bottom: top + h }))
    }
    const later = () => frame || (frame = requestAnimationFrame(update))
    update()
    scroller.addEventListener('scroll', later, { passive: true })
    addEventListener('resize', later)
    return () => (cancelAnimationFrame(frame), scroller.removeEventListener('scroll', later), removeEventListener('resize', later))
  }, [on, body])
  useLayoutEffect(() => {
    if (on) for (const tr of body.current?.querySelectorAll('tr[data-row]') ?? []) heights.current.set(tr.dataset.row, tr.offsetHeight)
  })
  return on ? rowWindow(rows.map((r) => r.id), heights.current, view.top, view.bottom) : { from: 0, to: rows.length, top: 0, bottom: 0 }
}

// Liste und Kanban: je Gruppe oder Spalte erst 200 Punkte, der Rest auf Knopfdruck. Sonst dauert eine sehr große Liste Sekunden
const PAGE = 200
function useMore() {
  const [more, setMore] = useState({}) // Gruppe → Anzahl
  const limit = (key) => more[key] ?? PAGE
  return {
    shown: (key, items) => (items.length > limit(key) ? items.slice(0, limit(key)) : items),
    button(key, items) {
      const rest = items.length - limit(key)
      if (rest <= 0) return null
      return (
        <button onClick={() => setMore((m) => ({ ...m, [key]: limit(key) + PAGE }))} className="rounded-md px-2.5 py-1 text-muted hover:bg-hover hover:text-text">
          Weitere {Math.min(PAGE, rest)} anzeigen (noch {rest.toLocaleString('de-DE')})
        </button>
      )
    },
  }
}

// Zeigt sich beim Daraufzeigen und per Tastatur, mit Auswahl immer. Braucht „group“ an der Zeile oder Karte
const MarkBox = ({ row, marks, order, className }) => (
  <input
    type="checkbox" aria-label={`${row.title || 'Ohne Titel'} auswählen`} title="Auswählen, mit Umschalt den ganzen Bereich"
    checked={marks.marked.has(row.id)} onChange={(e) => marks.toggle(row.id, e.nativeEvent.shiftKey, order)}
    onClick={(e) => e.stopPropagation()} // die Karte würde den Punkt öffnen
    className={`size-4 shrink-0 accent-[var(--accent)] ${marks.picked.length ? '' : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100'} ${className}`}
  />
)

const VIEWS = [
  { id: 'table', label: 'Tabelle', icon: Table },
  { id: 'list', label: 'Liste', icon: ListBullets },
  { id: 'kanban', label: 'Kanban', icon: Kanban },
  { id: 'calendar', label: 'Kalender', icon: CalendarBlank },
  { id: 'timeline', label: 'Zeitleiste', icon: ChartBarHorizontal },
]

const SORT_BUTTON = ['list', 'kanban'] // die Tabelle sortiert im Spaltenkopf, Kalender und Zeitleiste nach Datum

export default function DatabaseView({ db, rows, onOpen, onAdd, onRow, onMany, onConfig, onTitle, onSave }) {
  const config = db.config
  const fields = config.fields
  const [panel, setPanel] = useState(null) // 'felder' | 'regeln'
  const [sortMenu, setSortMenu] = useState(null)
  const closeSort = useCallback(() => setSortMenu(null), [])
  const [title, setTitle] = useState(db.title)
  useEffect(() => setTitle(db.title), [db.title])

  const setConfig = (patch) => onConfig({ ...config, ...patch })
  const addOption = (fieldId, name) =>
    setConfig({ fields: fields.map((f) => (f.id === fieldId && !f.options.some((o) => o.id === name) ? { ...f, options: [...f.options, { id: name, name, color: 'grau' }] } : f)) })
  const toggle = (row) => {
    const sf = statusField(fields)
    if (!sf) return
    const target = isDone(row, fields) ? sf.options.find((o) => !o.done) : sf.options.find((o) => o.done)
    onRow(row.id, { props: { ...row.props, [sf.id]: target?.id ?? null } })
  }

  const sorts = sortsOf(config, config.view)
  const setSorts = (list) => setConfig({ sorts: { ...config.sorts, [config.view]: list } })
  const visible = sortRows(config.hideDone && config.view !== 'kanban' ? rows.filter((r) => !isDone(r, fields)) : rows, fields, sorts)
  const hasStatus = !!statusField(fields)
  const dateFields = fields.filter((f) => f.type === 'date')

  return (
    <div className="flex h-full">
      <div data-scroll className="min-w-0 flex-1 overflow-y-auto">
        <Cover node={db} onSave={onSave} />
        <div className={`px-6 pb-24 md:px-12 ${db.cover ? 'pt-4' : 'pt-10'}`}>
          <IconRow node={db} onSave={onSave} />
          <input
            value={title}
            aria-label="Name der Liste"
            placeholder="Ohne Titel"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => title !== db.title && onTitle(title)}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            className="mb-5 w-full bg-transparent text-[32px] font-semibold leading-tight tracking-tight outline-none placeholder:text-faint"
          />

          <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-line pb-3">
            <div role="tablist" aria-label="Ansicht" className="flex gap-1">
              {VIEWS.map((v) => (
                <button
                  key={v.id}
                  role="tab"
                  aria-selected={config.view === v.id}
                  onClick={() => setConfig({ view: v.id })}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 ${config.view === v.id ? 'bg-accent-soft text-text' : 'text-muted hover:bg-hover hover:text-text'}`}
                >
                  <v.icon size={16} /> {v.label}
                </button>
              ))}
            </div>
            <span className="flex-1" />
            {hasStatus && config.view !== 'kanban' && (
              <label className="flex cursor-pointer items-center gap-2 text-muted">
                <input type="checkbox" checked={config.hideDone} onChange={(e) => setConfig({ hideDone: e.target.checked })} className="accent-[var(--accent)]" />
                Erledigte ausblenden
              </label>
            )}
            {SORT_BUTTON.includes(config.view) && (
              <button
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect()
                  setSortMenu(sortMenu ? null : { x: r.right - 336, y: r.bottom + 4 })
                }}
                onMouseDown={(e) => sortMenu && e.stopPropagation()} // sonst schließt das Menü beim Drücken und öffnet beim Klick wieder
                aria-expanded={!!sortMenu}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 ${sorts.length || sortMenu ? 'bg-accent-soft text-text' : 'text-muted hover:bg-hover hover:text-text'}`}
              >
                <ArrowsDownUp size={16} /> Sortieren{sorts.length ? ` (${sorts.length})` : ''}
              </button>
            )}
            {sortMenu && <SortMenu x={sortMenu.x} y={sortMenu.y} fields={fields} sorts={sorts} onSorts={setSorts} onClose={closeSort} />}
            <button onClick={() => setPanel(panel === 'regeln' ? null : 'regeln')} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 ${panel === 'regeln' || config.rules?.some((r) => r.enabled) ? 'bg-accent-soft text-text' : 'text-muted hover:bg-hover hover:text-text'}`}>
              <MagicWand size={16} /> Regeln{config.rules?.length ? ` (${config.rules.length})` : ''}
            </button>
            <button onClick={() => setPanel(panel === 'felder' ? null : 'felder')} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 ${panel === 'felder' ? 'bg-accent-soft' : 'text-muted hover:bg-hover hover:text-text'}`}>
              <SlidersHorizontal size={16} /> Felder
            </button>
          </div>

          <QuickAdd onAdd={onAdd} list={db.id} />

          {config.view === 'table' && (
            <TableView
              db={db}
              rows={visible}
              fields={fields}
              sorts={sorts}
              onSorts={setSorts}
              widths={config.widths ?? {}}
              onWidths={(widths) => setConfig({ widths })}
              onFields={(next) => setConfig({ fields: next })}
              onOpen={onOpen}
              onRow={onRow}
              onMany={onMany}
              addOption={addOption}
            />
          )}
          {config.view === 'list' && <ListView db={db} rows={visible} fields={fields} onOpen={onOpen} onToggle={toggle} drag={!sorts.length} onRow={onRow} onMany={onMany} addOption={addOption} />}
          {config.view === 'kanban' && (
            hasStatus
              ? <KanbanView db={db} rows={visible} fields={fields} onOpen={onOpen} onRow={onRow} onMany={onMany} addOption={addOption} />
              : <p className="text-muted">Kanban braucht ein Feld vom Typ Status. Lege es unter „Felder“ an.</p>
          )}
          {config.view === 'calendar' && (
            <CalendarView
              rows={rows}
              dbOf={() => db}
              field={dateFields.some((f) => f.id === config.calendarField) ? config.calendarField : dateFields[0]?.id ?? 'due'}
              hideDone={config.hideDone}
              onOpen={onOpen}
              onRow={onRow}
              onAdd={onAdd}
              header={dateFields.length > 1 && (
                <Select value={config.calendarField ?? dateFields[0].id} onChange={(e) => setConfig({ calendarField: e.target.value })} aria-label="Datumsfeld" className="rounded-md border border-line bg-raised px-2 py-1">
                  {dateFields.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </Select>
              )}
            />
          )}
          {config.view === 'timeline' && <TimelineView db={db} rows={visible} fields={fields} config={config} onConfig={onConfig} onRow={onRow} onOpen={onOpen} />}
          {!rows.length && <p className="mt-2 text-muted">Noch keine Punkte. Tippe oben einen ein und drücke Enter.</p>}
        </div>
      </div>
      {panel === 'felder' && <FieldsPanel config={config} onConfig={onConfig} onClose={() => setPanel(null)} />}
      {panel === 'regeln' && <RulesPanel db={db} config={config} onConfig={onConfig} onClose={() => setPanel(null)} />}
    </div>
  )
}

// Sortieren nach mehreren Ebenen für die aktuelle Ansicht
function SortMenu({ x, y, fields, sorts, onSorts, onClose }) {
  const cols = [...fields.filter((f) => f.type === 'nr'), TITLE, ...fields.filter((f) => f.type !== 'nr')]
  const free = cols.filter((c) => !sorts.some((s) => s.field === c.id))
  const change = (i, patch) => onSorts(sorts.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const select = 'rounded-md border border-line bg-raised px-2 py-1'
  return (
    <Menu x={x} y={y} onClose={onClose} role="dialog" label="Sortieren">
      <div className="w-80 p-1.5">
        {sorts.map((s, i) => (
          <div key={i} className="mb-1.5 flex items-center gap-1.5">
            <span className="w-10 shrink-0 text-xs text-faint">{i ? 'dann' : 'Nach'}</span>
            <Select value={s.field} onChange={(e) => change(i, { field: e.target.value })} aria-label={`Feld der ${i + 1}. Ebene`} className={`min-w-0 flex-1 ${select}`}>
              {cols.filter((c) => c.id === s.field || free.includes(c)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
            <Select value={s.dir} onChange={(e) => change(i, { dir: e.target.value })} aria-label={`Richtung der ${i + 1}. Ebene`} className={select}>
              <option value="asc">Aufsteigend</option>
              <option value="desc">Absteigend</option>
            </Select>
            <button aria-label={`${i + 1}. Ebene entfernen`} onClick={() => onSorts(sorts.filter((_, j) => j !== i))} className="rounded p-1 text-faint hover:bg-hover hover:text-text">
              <X size={14} />
            </button>
          </div>
        ))}
        {!sorts.length && <p className="px-1 pb-1.5 text-xs text-muted">Ohne Sortierung gilt die eigene Reihenfolge (Zeilen ziehen).</p>}
        {free.length > 0 && <MenuItem icon={Plus} onClick={() => onSorts([...sorts, { field: free[0].id, dir: 'asc' }])}>{sorts.length ? 'Weitere Ebene' : 'Sortierung hinzufügen'}</MenuItem>}
        {sorts.length > 0 && <MenuItem icon={X} onClick={() => onSorts([])}>Sortierung entfernen</MenuItem>}
      </div>
    </Menu>
  )
}

function TableView({ db, rows, fields, sorts, onSorts, widths, onWidths, onFields, onOpen, onRow, onMany, addOption }) {
  const box = useRef(null)
  const marks = useMarks(db, rows, box)
  const { canPick, picked } = marks
  const body = useRef(null)
  const win = useTableWindow(rows, body)
  const gap = (height) => height > 0 && <tr aria-hidden style={{ height }}><td colSpan={cols.length + 1} /></tr>
  const cols = [...fields.filter((f) => f.type === 'nr'), TITLE, ...fields.filter((f) => f.type !== 'nr')]
  // Sortieren im Kopf: Klick nur nach dieser Spalte, Umschalt+Klick als weitere Ebene, Rechtsklick öffnet ein Menü
  const [headMenu, setHeadMenu] = useState(null) // { x, y, id }
  const closeHead = useCallback(() => setHeadMenu(null), [])
  const drag = useRowDrag(rows, onRow, !sorts.length)
  const [live, setLive] = useState(null) // Breiten während des Ziehens
  // Spalten umordnen: Kopf ziehen; Nummer und Titel bleiben vorne. Die Reihenfolge gilt für die ganze Liste
  const [colDrag, setColDrag] = useState(null)
  const [colOver, setColOver] = useState(null) // { id, side }
  const movable = (c) => c.type !== 'nr' && c.id !== 'title'
  const sideOf = (e) => (e.clientX - e.currentTarget.getBoundingClientRect().left < e.currentTarget.offsetWidth / 2 ? 'before' : 'after')
  function moveField(id, target, side) {
    const rest = fields.filter((x) => x.id !== id)
    rest.splice(rest.findIndex((x) => x.id === target) + (side === 'after' ? 1 : 0), 0, fields.find((x) => x.id === id))
    onFields(rest)
  }
  const width = (c) => (live ?? widths)[c.id] ?? COL_WIDTH[c.type] ?? 128
  const first = canPick ? 48 : 24
  const total = first + cols.reduce((s, c) => s + width(c), 0)

  // Spaltenbreite am rechten Rand ziehen; Doppelklick setzt sie zurück
  function resize(e, c) {
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const start = width(c)
    let next = widths
    const move = (ev) => setLive((next = { ...widths, [c.id]: Math.max(MIN_COL, Math.round(start + ev.clientX - startX)) }))
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      setLive(null)
      if (next !== widths) onWidths(next)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }
  const reset = (c) => {
    const { [c.id]: _, ...rest } = widths
    onWidths(rest)
  }

  return (
    <div ref={box}>
    {picked.length > 0 && <BulkBar db={db} rows={picked} fields={fields} onMany={onMany} onClear={marks.clear} addOption={addOption} />}
    <div className="overflow-x-auto">
      <table className="table-fixed border-collapse" style={{ width: total, minWidth: '100%' }}>
        <colgroup>
          <col style={{ width: first }} />
          {cols.map((c) => <col key={c.id} style={{ width: width(c) }} />)}
        </colgroup>
        <thead>
          <tr className="border-b border-line text-left text-xs text-muted">
            <th className="p-0 text-right">
              {canPick && rows.length > 0 && (
                <input
                  type="checkbox" aria-label="Alle sichtbaren Punkte auswählen" title="Alle sichtbaren Punkte auswählen"
                  checked={picked.length === rows.length} ref={(el) => el && (el.indeterminate = picked.length > 0 && picked.length < rows.length)}
                  onChange={marks.all} className="mr-1.5 size-4 align-middle accent-[var(--accent)]"
                />
              )}
            </th>
            {cols.map((c) => { const level = sorts.findIndex((s) => s.field === c.id); return (
              <th
                key={c.id}
                draggable={movable(c)}
                onDragStart={(e) => {
                  if (e.target.closest('[role=separator]')) return e.preventDefault() // Breite ziehen, nicht die Spalte
                  setColDrag(c.id)
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('application/x-nexora-feld', c.id)
                }}
                onDragEnd={() => (setColDrag(null), setColOver(null))}
                onDragOver={(e) => {
                  if (!colDrag || colDrag === c.id || !movable(c)) return
                  e.preventDefault()
                  const side = sideOf(e)
                  if (colOver?.id !== c.id || colOver.side !== side) setColOver({ id: c.id, side })
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  if (colDrag && colDrag !== c.id && movable(c)) moveField(colDrag, c.id, sideOf(e))
                  setColDrag(null)
                  setColOver(null)
                }}
                title={`${movable(c) ? 'Ziehen verschiebt die Spalte. ' : ''}Klick sortiert, Umschalt+Klick als weitere Ebene, Rechtsklick für mehr`}
                onContextMenu={(e) => (e.preventDefault(), setHeadMenu({ x: e.clientX, y: e.clientY, id: c.id }))}
                className={`relative whitespace-nowrap px-1.5 py-1.5 font-medium ${movable(c) ? 'cursor-grab' : ''} ${colDrag === c.id ? 'opacity-50' : ''} ${colOver?.id === c.id ? (colOver.side === 'before' ? 'shadow-[inset_2px_0_0_var(--accent)]' : 'shadow-[inset_-2px_0_0_var(--accent)]') : ''}`}
              >
                <button
                  onMouseDown={(e) => e.shiftKey && e.preventDefault()} // Umschalt+Klick markiert sonst Text
                  onClick={(e) => onSorts(headSort(sorts, c.id, e.shiftKey))}
                  className="flex max-w-full items-center gap-1 overflow-hidden hover:text-text"
                >
                  <span className="truncate">{c.name}</span>
                  {level >= 0 && (sorts[level].dir === 'asc' ? <SortAscending size={13} /> : <SortDescending size={13} />)}
                  {level >= 0 && sorts.length > 1 && <span className="text-[10px] text-faint">{level + 1}</span>}
                </button>
                <span
                  role="separator"
                  aria-label={`Breite von ${c.name} ändern`}
                  title="Breite ziehen, Doppelklick setzt zurück"
                  onPointerDown={(e) => resize(e, c)}
                  onDoubleClick={() => reset(c)}
                  className="absolute -right-1 top-1 bottom-1 z-10 w-2 cursor-col-resize rounded hover:bg-accent/40"
                />
              </th>
            )})}
          </tr>
        </thead>
        <tbody ref={body}>
          {gap(win.top)}
          {rows.slice(win.from, win.to).map((r) => (
            <tr key={r.id} data-row={r.id} {...drag.target(r)} className={`group border-b border-line ${isDone(r, fields) ? 'opacity-60' : ''} ${drag.mark(r)}`}>
              <td className="px-0 py-0.5 align-middle">
                <span className="flex items-center justify-end">
                {drag.enabled && (
                  <span {...drag.handle(r)} title="Ziehen, um die Reihenfolge zu ändern" aria-label="Zeile verschieben" className="invisible flex cursor-grab justify-center text-faint group-hover:visible">
                    <DotsSixVertical size={16} weight="bold" />
                  </span>
                )}
                {canPick && <MarkBox row={r} marks={marks} className="ml-1 mr-1.5" />}
                </span>
              </td>
              {cols.map((c) => (
                <td key={c.id} className="px-0 py-0.5 align-middle">
                  {c.type === 'title' ? (
                    <TitleCell row={r} onOpen={onOpen} onTitle={(title) => onRow(r.id, { title })} />
                  ) : (
                    <FieldEditor
                      field={c}
                      value={r.props?.[c.id]}
                      db={db}
                      onChange={(v) => onRow(r.id, { props: { ...r.props, [c.id]: v } })}
                      onAddOption={(name) => addOption(c.id, name)}
                      rowId={r.id}
                    />
                  )}
                </td>
              ))}
            </tr>
          ))}
          {gap(win.bottom)}
        </tbody>
      </table>
      {headMenu && <HeadSortMenu {...headMenu} sorts={sorts} onSorts={onSorts} onClose={closeHead} />}
    </div>
    </div>
  )
}

// Rechtsklick auf einen Spaltenkopf
function HeadSortMenu({ x, y, id, sorts, onSorts, onClose }) {
  const level = sorts.findIndex((s) => s.field === id)
  const pick = (next) => (onSorts(next), onClose())
  return (
    <Menu x={x} y={y} onClose={onClose} label="Sortieren">
      <MenuItem icon={SortAscending} onClick={() => pick([{ field: id, dir: 'asc' }])}>Aufsteigend sortieren</MenuItem>
      <MenuItem icon={SortDescending} onClick={() => pick([{ field: id, dir: 'desc' }])}>Absteigend sortieren</MenuItem>
      {sorts.length > 0 && level < 0 && <MenuItem icon={Plus} onClick={() => pick([...sorts, { field: id, dir: 'asc' }])}>Als weitere Ebene</MenuItem>}
      {level >= 0 && sorts.length > 1 && <MenuItem icon={X} onClick={() => pick(sorts.filter((_, j) => j !== level))}>Diese Ebene entfernen</MenuItem>}
      {sorts.length > 0 && <MenuItem icon={X} onClick={() => pick([])}>Sortierung entfernen</MenuItem>}
    </Menu>
  )
}

function TitleCell({ row, onOpen, onTitle }) {
  const [text, setText] = useState(row.title)
  useEffect(() => setText(row.title), [row.title])
  const mention = useMentionInput(text, setText)
  return (
    <span className="flex items-center">
      <span className="min-w-0 flex-1">
        <input
          ref={mention.ref}
          value={text}
          aria-label="Titel"
          placeholder="Ohne Titel"
          onChange={(e) => (setText(e.target.value), mention.track(e))}
          onSelect={mention.track}
          onBlur={() => (mention.close(), text !== row.title && onTitle(text))}
          onKeyDown={(e) => mention.keyDown(e) || (e.key === 'Enter' && e.currentTarget.blur())}
          className="w-full min-w-0 rounded bg-transparent px-1.5 py-1 font-medium outline-none placeholder:text-faint hover:bg-hover focus:bg-raised focus:ring-1 focus:ring-accent"
        />
        {mention.list}
        <LastComment id={row.id} className="-mt-1 px-1.5 pb-1" />
      </span>
      <CommentCount id={row.id} />
      <Progress tasks={row.tasks} />
      <button
        aria-label="Als Seite öffnen"
        title="Als Seite öffnen"
        onClick={() => onOpen(row.id)}
        className="invisible ml-1 shrink-0 rounded p-1 text-muted hover:bg-hover hover:text-text group-hover:visible focus:visible"
      >
        <ArrowSquareOut size={15} />
      </button>
    </span>
  )
}

function ListView({ db, rows, fields, onOpen, onToggle, drag: canDrag, onRow, onMany, addOption }) {
  const drag = useRowDrag(rows, onRow, canDrag)
  const more = useMore()
  const sf = statusField(fields)
  const groups = (sf
    ? [...sf.options.map((o) => ({ key: o.id, label: o, items: rows.filter((r) => r.props?.[sf.id] === o.id) })),
       { key: 'none', label: null, items: rows.filter((r) => !sf.options.some((o) => o.id === r.props?.[sf.id])) }]
    : [{ key: 'all', label: null, items: rows }]).filter((g) => g.items.length).map((g) => ({ ...g, shown: more.shown(g.key, g.items) }))
  const box = useRef(null)
  const marks = useMarks(db, groups.flatMap((g) => g.shown), box) // nur, was zu sehen ist
  return (
    <div ref={box}>
    {marks.picked.length > 0 && <BulkBar db={db} rows={marks.picked} fields={fields} onMany={onMany} onClear={marks.clear} addOption={addOption} />}
    {groups.map((g) => (
    <section key={g.key} className="mb-6">
      {sf && (
        <h2 className="mb-1.5 flex items-center gap-2 px-2">
          {g.label ? <Chip color={g.label.color}>{g.label.name}</Chip> : <span className="text-muted">Ohne Status</span>}
          <span className="text-xs text-faint">{g.items.length}</span>
        </h2>
      )}
      <ul className="divide-y divide-line border-y border-line">
        {g.shown.map((r) => (
          <RowItem
            key={r.id} row={r} db={db} onOpen={onOpen} onToggle={onToggle} drag={{ ...drag.handle(r), ...drag.target(r) }}
            mark={`${drag.mark(r)} ${marks.marked.has(r.id) ? 'bg-accent-soft' : ''}`}
            lead={marks.canPick && <MarkBox row={r} marks={marks} order={g.shown} />}
          />
        ))}
      </ul>
      {more.button(g.key, g.items)}
    </section>
    ))}
    </div>
  )
}

function KanbanView({ db, rows, fields, onOpen, onRow, onMany, addOption }) {
  const sf = statusField(fields)
  const [over, setOver] = useState(null)
  const cards = fields.filter((f) => ['date', 'select', 'person', 'multi'].includes(f.type) && f.id !== 'followup')
  const more = useMore()
  const columns = sf.options.map((o, i) => {
    const all = rows.filter((r) => (r.props?.[sf.id] ?? (i === 0 ? o.id : null)) === o.id)
    return { o, all, items: more.shown(o.id, all) }
  })
  const box = useRef(null)
  const marks = useMarks(db, columns.flatMap((c) => c.items), box) // nur, was in einer Spalte zu sehen ist

  function startDrag(e, row) {
    e.dataTransfer.setData('text/plain', row.id)
    if (marks.picked.length < 2 || !marks.marked.has(row.id)) return
    // Der Browser braucht für das Bild beim Ziehen ein Element im Dokument
    const tag = document.createElement('div')
    tag.textContent = `${marks.picked.length} Punkte`
    tag.className = 'fixed -top-40 left-0 rounded-md bg-accent px-3 py-1.5 font-medium text-white dark:text-bg'
    document.body.append(tag)
    e.dataTransfer.setDragImage(tag, 12, 12)
    setTimeout(() => tag.remove())
  }
  // Eine ausgewählte Karte nimmt alle ausgewählten mit, jede andere bewegt sich allein
  function drop(row, to) {
    if (marks.picked.length > 1 && marks.marked.has(row.id)) {
      const changes = bulkChanges(marks.picked, sf, to)
      if (changes.length) onMany(changes, bulkLabel(sf, changes))
    } else if (row.props?.[sf.id] !== to) onRow(row.id, { props: { ...row.props, [sf.id]: to } })
  }

  return (
    <div ref={box}>
    {marks.picked.length > 0 && <BulkBar db={db} rows={marks.picked} fields={fields} onMany={onMany} onClear={marks.clear} addOption={addOption} />}
    <div className="flex gap-3 overflow-x-auto pb-4">
      {columns.map(({ o, all, items }) => (
        <section
          key={o.id}
          aria-label={o.name}
          onDragOver={(e) => (e.preventDefault(), setOver(o.id))}
          onDragLeave={() => setOver(null)}
          onDrop={(e) => {
            e.preventDefault()
            setOver(null)
            const row = rows.find((r) => r.id === e.dataTransfer.getData('text/plain'))
            if (row) drop(row, o.id)
          }}
          className={`flex w-64 shrink-0 flex-col gap-2 rounded-lg p-2 ${over === o.id ? 'bg-accent-soft' : 'bg-side'}`}
        >
          <h2 className="flex items-center gap-2 px-1 py-0.5">
            <Chip color={o.color}>{o.name}</Chip>
            <span className="text-xs text-faint">{all.length}</span>
          </h2>
          {items.map((r) => (
            <article
              key={r.id}
              draggable
              onDragStart={(e) => startDrag(e, r)}
              onClick={() => onOpen(r.id)}
              className={`group anim-row cursor-grab rounded-md border bg-raised p-2.5 ${marks.marked.has(r.id) ? 'border-accent' : 'border-line'} shadow-sm transition-[transform,box-shadow] duration-200 hover:-translate-y-px hover:shadow-md active:cursor-grabbing`}
            >
              <div className="mb-1.5 flex items-start gap-2">
                <p className={`min-w-0 flex-1 break-words font-medium ${o.done ? 'text-muted line-through' : ''}`}>{r.title || 'Ohne Titel'}</p>
                {marks.canPick && <MarkBox row={r} marks={marks} order={items} className="mt-0.5" />}
              </div>
              <LastComment id={r.id} className="-mt-1 mb-1.5" />
              <div className="flex flex-wrap items-center gap-1.5">
                {r.props?.nr && <FieldValue field={{ type: 'nr' }} value={r.props.nr} db={db} />}
                <CommentCount id={r.id} />
                <Progress tasks={r.tasks} />
                {cards.map((f) => <FieldValue key={f.id} field={f} value={r.props?.[f.id]} db={db} done={o.done} />)}
              </div>
            </article>
          ))}
          {more.button(o.id, all)}
        </section>
      ))}
    </div>
    </div>
  )
}

// Felder anlegen, umbenennen, löschen; Auswahl-Optionen pflegen
function FieldsPanel({ config, onConfig, onClose }) {
  const [name, setName] = useState('')
  const [type, setType] = useState('text')
  const fields = config.fields
  const setFields = (next) => onConfig({ ...config, fields: next })
  const setField = (id, patch) => setFields(fields.map((f) => (f.id === id ? { ...f, ...patch } : f)))
  const hasType = (t) => fields.some((f) => f.type === t)

  function add() {
    if (!name.trim()) return
    // feste IDs, weil Wiederholung und Zeitleiste genau diese Felder lesen
    const f = { id: { repeat: 'repeat', deps: 'after' }[type] ?? newId(), name: name.trim(), type }
    if (['select', 'multi', 'status'].includes(type)) {
      f.options = type === 'status'
        ? [{ id: newId(), name: 'Offen', color: 'grau' }, { id: newId(), name: 'Erledigt', color: 'gruen', done: true }]
        : []
    }
    setFields([...fields, f])
    setName('')
  }

  return (
    <aside aria-label="Felder" className="anim-panel flex w-80 shrink-0 flex-col border-l border-line bg-side">
      <div className="flex h-12 items-center justify-between px-4">
        <h2 className="font-semibold">Felder</h2>
        <button aria-label="Schließen" onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-text"><X size={16} /></button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto px-4 pb-6">
        {fields.map((f) => (
          <div key={f.id} className="rounded-lg border border-line bg-raised p-3">
            <div className="flex items-center gap-2">
              <BlurInput value={f.name} label="Feldname" onCommit={(v) => v && setField(f.id, { name: v })} className="font-medium" />
              <span className="shrink-0 text-xs text-faint">{TYPES[f.type]}</span>
              <ConfirmButton compact onConfirm={() => setFields(fields.filter((x) => x.id !== f.id))} />
            </div>
            {f.type === 'nr' && (
              <label className="mt-2 flex items-center gap-2 text-muted">
                Präfix
                <BlurInput value={config.prefix} label="Präfix" onCommit={(v) => onConfig({ ...config, prefix: v })} className="w-24" />
                <span className="text-xs text-faint">nächste: {config.nextNr}</span>
              </label>
            )}
            {f.options && <OptionsEditor field={f} onChange={(options) => setField(f.id, { options })} />}
          </div>
        ))}

        <div className="rounded-lg border border-dashed border-line p-3">
          <p className="mb-2 font-medium">Neues Feld</p>
          <input
            value={name}
            placeholder="Name"
            aria-label="Name des neuen Felds"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
            className="mb-2 w-full rounded-md border border-line bg-bg px-2 py-1 outline-none focus:border-accent"
          />
          <div className="flex gap-2">
            <Select value={type} onChange={(e) => setType(e.target.value)} aria-label="Typ" className="flex-1 rounded-md border border-line bg-bg px-2 py-1">
              {Object.entries(TYPES)
                .filter(([t]) => !(['nr', 'status', 'repeat', 'deps'].includes(t) && hasType(t)))
                .map(([t, label]) => <option key={t} value={t}>{label}</option>)}
            </Select>
            <button onClick={add} className="flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 font-medium text-white dark:text-bg">
              <Plus size={14} weight="bold" /> Hinzufügen
            </button>
          </div>
        </div>
      </div>
    </aside>
  )
}

function OptionsEditor({ field, onChange }) {
  const set = (id, patch) => onChange(field.options.map((o) => (o.id === id ? { ...o, ...patch } : o)))
  return (
    <ul className="mt-2 space-y-1">
      {field.options.map((o) => (
        <li key={o.id} className="flex items-center gap-2">
          <ChipColor value={o.color} label={`Farbe von ${o.name}`} onChange={(color) => set(o.id, { color })} />
          <BlurInput value={o.name} label="Option" onCommit={(v) => v && set(o.id, { name: v })} />
          {field.type === 'status' && (
            <label className="flex shrink-0 items-center gap-1 text-xs text-muted" title="Zählt als erledigt">
              <input type="checkbox" checked={!!o.done} onChange={(e) => set(o.id, { done: e.target.checked })} className="accent-[var(--accent)]" />
              erledigt
            </label>
          )}
          <button aria-label={`${o.name} entfernen`} onClick={() => onChange(field.options.filter((x) => x.id !== o.id))} className="shrink-0 rounded p-0.5 text-faint hover:text-danger">
            <X size={13} />
          </button>
        </li>
      ))}
      <li>
        <button
          onClick={() => onChange([...field.options, { id: newId(), name: 'Neu', color: 'grau' }])}
          className="flex items-center gap-1 rounded px-1 py-0.5 text-xs text-muted hover:bg-hover hover:text-text"
        >
          <Plus size={12} /> Option
        </button>
      </li>
    </ul>
  )
}

function BlurInput({ value, label, onCommit, className = '' }) {
  const [text, setText] = useState(value ?? '')
  useEffect(() => setText(value ?? ''), [value])
  return (
    <input
      value={text}
      aria-label={label}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== (value ?? '') && onCommit(text.trim())}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      className={`min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 outline-none hover:bg-hover focus:bg-bg focus:ring-1 focus:ring-accent ${className}`}
    />
  )
}
