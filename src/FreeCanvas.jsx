import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { MagnifyingGlassMinus, MagnifyingGlassPlus, Trash } from '@phosphor-icons/react'
import Editor from './Editor.jsx'
import { parseBoxes, parseInk, serializeBoxes } from './free.js'
import { inkExtent } from './ink.js'
import { InkOverlay, InkToolbar, useInk, useStrokes } from './Ink.jsx'
import { createBoxCarets } from './boxcarets.js'
import { addBox, boxText, changeBoxes, changeInk, cleanBoxes, hideBox, isBlank, listBoxes, listInk } from './teamfree.js'

const TOP = 20 // Platz für die Ziehleiste über dem obersten Kasten
const NEW_WIDTH = 440 // Codeblock-Leiste passt ohne Umbruch
const clampZoom = (z) => Math.min(2, Math.max(0.5, z))
const newId = () => crypto.randomUUID()

// Freie Seite wie OneNote: Klick auf leere Fläche legt einen Kasten an, jeder Kasten ist ein vollwertiger Editor.
// body: eigene Seite, gespeichert wird immer das ganze Markdown über onChange
export default function FreeCanvas({ body, editable, onChange }) {
  return <Canvas page={useOwnPage(body, onChange)} editable={editable} />
}

// Dieselbe Seite als gemeinsamer Text (livetext.js, teamfree.js). onType bei jeder eigenen Änderung
export function LiveFreeCanvas({ live, editable, onType }) {
  return <Canvas page={useLivePage(live, onType)} editable={editable} />
}

/* Beide liefern dasselbe:
   boxes, ink: was zu sehen ist; get(): aktuelle Kästen
   preview(next): während des Ziehens zeigen; commit(next, base): speichern, was sich seit base geändert hat
   create(box): leerer Kasten; insert(boxes): Kästen mit Text (md); copy(ids): Kästen mit Text; remove(id)
   enter(id), leave(id): ein Kasten wird bearbeitet oder verlassen
   setInk(next, base): Striche speichern, gibt next mit Kennungen zurück
   history: { begin(), undo() }, begin() vor jeder Aktion auf der Fläche; editor(box): Angaben für den Editor im Kasten */

function useOwnPage(body, onChange) {
  const [boxes, setBoxes] = useState(() => parseBoxes(body).map((b) => ({ ...b, id: newId() })))
  const [ink, setInkState] = useState(() => parseInk(body).map((s) => ({ ...s, id: newId() })))
  const latest = useRef(boxes)
  const inkRef = useRef(ink)
  const past = useRef([])
  const save = () => onChange(serializeBoxes(latest.current, inkRef.current))
  function put(next, store) {
    latest.current = next
    setBoxes(next)
    if (store) save()
  }
  function putInk(next) {
    const used = new Set()
    inkRef.current = next.map((s) => {
      const id = s.id && !used.has(s.id) ? s.id : newId()
      used.add(id)
      return id === s.id ? s : { ...s, id }
    })
    setInkState(inkRef.current)
    save()
    return inkRef.current
  }
  return {
    boxes,
    ink,
    get: () => latest.current,
    preview: (next) => put(next, false),
    commit: (next) => put(next, true),
    create(box) {
      const id = newId()
      put([...latest.current, { ...box, id, md: '' }], false)
      return id
    },
    insert(list) {
      const added = list.map((b) => ({ ...b, id: newId() }))
      put([...latest.current, ...added], true)
      return added.map((b) => b.id)
    },
    copy: (ids) => latest.current.filter((b) => ids.includes(b.id)).map(({ id, ...b }) => b),
    remove: (id) => put(latest.current.filter((b) => b.id !== id), true),
    enter() {},
    // Leere Kästen verschwinden, sobald man woanders hinklickt (wie in OneNote)
    leave(id) {
      if (!latest.current.find((b) => b.id === id)?.md.trim()) put(latest.current.filter((b) => b.id !== id), false)
    },
    setInk: putInk,
    history: {
      begin: () => past.current.push({ boxes: latest.current, ink: inkRef.current }),
      undo() {
        const last = past.current.pop()
        if (!last) return false
        put(last.boxes, false)
        putInk(last.ink)
        return true
      },
    },
    editor: (b) => ({ markdown: b.md, onChange: (md) => put(latest.current.map((x) => (x.id === b.id ? { ...x, md } : x)), true) }),
  }
}

function useLivePage(live, onType) {
  const { doc } = live
  const me = useRef(null)
  me.current ??= {
    origin: {}, // eigene Schritte auf der Fläche, für Rückgängig
    open: new Set(), // hier offen: bleibt sichtbar, auch leer oder gerade von jemand anderem gelöscht
    moving: null, // Kästen während des Ziehens: Kennung → { x, y, w }
    editors: new Map(), // Kennung → unveränderliche Angaben, sonst baut sich der Editor neu auf
    carets: createBoxCarets(doc, live.awareness), // weckt bei einer Schreibmarke nur ihren Kasten
    ink: null, // null: neu lesen
    cleaned: false,
  }
  const my = me.current
  const read = () => {
    my.ink ??= listInk(doc)
    const boxes = listBoxes(doc, my.open).filter((b) => my.open.has(b.id) || !isBlank(doc, b.id))
    return { ink: my.ink, boxes: my.moving ? boxes.map((b) => ({ ...b, ...my.moving.get(b.id) })) : boxes }
  }
  const [shown, setShown] = useState(read)
  const latest = useRef(shown)
  const refresh = () => {
    const next = read()
    if (next.ink === latest.current.ink && JSON.stringify(next.boxes) === JSON.stringify(latest.current.boxes)) return
    setShown((latest.current = next))
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const undo = useRef(null)
  useEffect(() => {
    const ink = doc.getMap('ink')
    let timer = 0
    const inkChanged = () => (my.ink = null)
    // Kurz sammeln: beim Tippen kommt für jedes Zeichen eine Änderung
    const changed = () => (timer ||= setTimeout(() => ((timer = 0), refreshRef.current()), 30))
    // Alles aus einer Aktion ist ein Schritt, begin() trennt die Aktionen
    const manager = new Y.UndoManager([doc.getMap('boxes'), ink], { trackedOrigins: new Set([my.origin]), captureTimeout: Infinity })
    undo.current = manager
    ink.observe(inkChanged)
    doc.on('update', changed)
    my.ink = null
    refreshRef.current()
    return () => {
      clearTimeout(timer)
      ink.unobserve(inkChanged)
      doc.off('update', changed)
      manager.destroy()
    }
  }, [doc, my])

  // Eigene Änderung auf der Fläche. Erst melden, sonst würde sie nicht gesendet
  function change(fn) {
    onType()
    live.typed()
    if (!my.cleaned) doc.transact(() => cleanBoxes(doc), 'clean')
    my.cleaned = true
    const out = fn()
    refresh()
    return out
  }
  return {
    ...shown,
    get: () => latest.current.boxes,
    preview(next) {
      my.moving = new Map(next.map(({ id, x, y, w }) => [id, { x, y, w }]))
      refresh()
    },
    commit(next, base) {
      my.moving = null
      change(() => doc.transact(() => changeBoxes(doc, base, next), my.origin))
    },
    create: (box) =>
      change(() => {
        const id = newId()
        my.open.add(id)
        return addBox(doc, box, { id })
      }),
    // Jeder Kasten für sich und nicht in einer gemeinsamen Transaktion, siehe addBox
    insert: (list) => change(() => list.map(({ md, one, ...box }) => addBox(doc, box, { fill: (text) => live.fill(text, md), origin: my.origin }))),
    copy: (ids) => latest.current.boxes.filter((b) => ids.includes(b.id)).map(({ id, one, ...b }) => ({ ...b, md: live.read(boxText(doc, id)) })),
    remove(id) {
      my.open.delete(id)
      undo.current?.stopCapturing()
      change(() => doc.transact(() => hideBox(doc, id), my.origin))
    },
    enter: (id) => my.open.add(id),
    leave(id) {
      my.open.delete(id)
      refresh()
    },
    setInk: (next, base) => change(() => doc.transact(() => changeInk(doc, base, next), my.origin)),
    history: { begin: () => undo.current?.stopCapturing(), undo: () => !!change(() => undo.current?.undo()) },
    editor(b) {
      if (!my.editors.has(b.id)) {
        const text = boxText(doc, b.id)
        my.editors.set(b.id, { doc, awareness: my.carets(text), text })
      }
      return { live: my.editors.get(b.id), onChange: (_, mine) => mine && (onType(), live.typed()) }
    },
  }
}

// Alle Kästen liegen in derselben Grid-Zelle, so wächst die Fläche von selbst nach rechts und unten mit.
// Darüber liegt die Zeichenebene; im Modus "Schreiben" klickt man durch sie hindurch.
function Canvas({ page, editable }) {
  const { boxes, ink } = page
  const [focus, setFocus] = useState(null)
  const [zoom, setZoom] = useState(1)
  const zoomRef = useRef(1)
  const pendingScroll = useRef(null)
  const canvas = useRef(null)
  const root = useRef(null)

  // Punkt auf der Fläche in ungezoomten Pixeln
  function local(e) {
    const r = canvas.current.getBoundingClientRect()
    return [Math.round((e.clientX - r.left) / zoomRef.current), Math.round((e.clientY - r.top) / zoomRef.current)]
  }

  const k = useInk({
    ink,
    setInk: page.setInk,
    local,
    scale: () => zoomRef.current,
    editable,
    history: page.history,
    container: root,
    // Lasso nimmt Kästen mit; ihre Höhe kennt nur das DOM
    boxes: {
      ...page,
      rects: () =>
        page.get().map((b) => ({ id: b.id, x: b.x, y: b.y, w: b.w, h: canvas.current?.querySelector(`[data-box="${b.id}"]`)?.offsetHeight ?? 40 })),
    },
  })
  const drawing = k.drawing

  function create(e) {
    if (!editable || e.target !== e.currentTarget) return
    const [x, y] = local(e)
    setFocus(page.create({ x: Math.max(0, x - 12), y: Math.max(TOP, y - 12), w: NEW_WIDTH }))
  }

  // Kasten verschieben oder Breite ändern
  function drag(e, box, mode) {
    if (!editable || e.button !== 0) return
    e.preventDefault()
    const start = { x: e.clientX, y: e.clientY }
    const base = page.get()
    let next = null
    const onMove = (ev) => {
      const dx = (ev.clientX - start.x) / zoomRef.current
      const dy = (ev.clientY - start.y) / zoomRef.current
      const fields = mode === 'move' ? { x: Math.max(0, box.x + dx), y: Math.max(TOP, box.y + dy) } : { w: Math.max(160, box.w + dx) }
      if (!next) page.history.begin()
      // Der Text kann sich währenddessen ändern, darum immer vom aktuellen Stand ausgehen
      next = page.get().map((b) => (b.id === box.id ? { ...b, ...fields } : b))
      page.preview(next)
    }
    const up = () => {
      removeEventListener('pointermove', onMove)
      removeEventListener('pointerup', up)
      if (next) page.commit(next, base)
    }
    addEventListener('pointermove', onMove)
    addEventListener('pointerup', up)
  }

  // Zoomen um einen Punkt (Mauszeiger oder Mitte), der dabei stehen bleibt
  function zoomTo(next, cx, cy) {
    next = clampZoom(next)
    const old = zoomRef.current
    if (Math.abs(next - old) < 0.001) return
    const r = canvas.current.getBoundingClientRect()
    pendingScroll.current = [((cx - r.left) / old) * (next - old), ((cy - r.top) / old) * (next - old)]
    zoomRef.current = next
    setZoom(next)
  }
  function zoomCenter(next) {
    const s = canvas.current.closest('.overflow-auto').getBoundingClientRect()
    zoomTo(next, s.left + s.width / 2, s.top + s.height / 2)
  }
  useLayoutEffect(() => {
    if (!pendingScroll.current) return
    const scroller = canvas.current.closest('.overflow-auto')
    scroller.scrollLeft += pendingScroll.current[0]
    scroller.scrollTop += pendingScroll.current[1]
    pendingScroll.current = null
  }, [zoom])
  useEffect(() => {
    const el = canvas.current
    // nicht passiv, sonst lässt sich das Scrollen bei Strg+Mausrad nicht verhindern
    const wheel = (e) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      zoomTo(zoomRef.current * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  function leave(e, id) {
    const el = e.currentTarget
    setTimeout(() => {
      if (document.hasFocus() && !el.contains(document.activeElement)) page.leave(id)
    })
  }

  const strokes = useStrokes(k.shown)
  const [inkW, inkH] = useMemo(() => inkExtent(k.shown), [k.shown])
  const zoomButton = 'grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-text'

  return (
    <div ref={root}>
      <InkToolbar k={k} tools={editable ? undefined : []} className="sticky left-12 top-14 z-20 mb-3">
        {editable && <span className="mx-1 h-5 w-px bg-line" />}
        <button aria-label="Verkleinern" title="Verkleinern" onClick={() => zoomCenter(zoom / 1.2)} className={zoomButton}>
          <MagnifyingGlassMinus size={17} />
        </button>
        <button aria-label="Zoom auf 100 %" title="Zoom zurücksetzen (Strg+Mausrad zoomt)" onClick={() => zoomCenter(1)} className="h-7 w-12 rounded-md text-xs tabular-nums text-muted hover:bg-hover hover:text-text">
          {Math.round(zoom * 100)} %
        </button>
        <button aria-label="Vergrößern" title="Vergrößern" onClick={() => zoomCenter(zoom * 1.2)} className={zoomButton}>
          <MagnifyingGlassPlus size={17} />
        </button>
      </InkToolbar>

      <div
        ref={canvas}
        onClick={create}
        style={{ zoom }}
        className={`free-canvas relative grid min-h-[60vh] w-max min-w-full pb-[50vh] pr-[40vw] ${editable && !drawing ? 'cursor-text' : ''}`}
      >
        {!boxes.length && !ink.length && (
          <p className="pointer-events-none text-faint" style={{ gridArea: '1 / 1', marginTop: TOP }}>
            {!editable ? 'Diese Seite ist leer.' : drawing ? 'Zeichne irgendwo.' : 'Klicke irgendwo, um zu schreiben, oder wähle oben den Stift.'}
          </p>
        )}
        {/* Platzhalter bis zum äußersten Strich, damit die Fläche auch mit der Zeichnung wächst */}
        <div aria-hidden style={{ gridArea: '1 / 1', marginLeft: inkW, marginTop: inkH, width: 1, height: 1 }} />
        {boxes.map((b) => (
          <div
            key={b.id}
            data-box={b.id}
            onFocus={() => page.enter(b.id)}
            onBlur={(e) => leave(e, b.id)}
            style={{ gridArea: '1 / 1', marginLeft: b.x, marginTop: b.y, width: b.w }}
            className={`group/box anim-pop relative self-start justify-self-start rounded-md border border-transparent ${editable && !drawing ? 'hover:border-line focus-within:border-line' : ''}`}
          >
            {editable && !drawing && (
              <div className="absolute inset-x-[-1px] -top-[18px] flex h-[18px] items-center gap-1 rounded-t-md bg-hover opacity-0 transition-opacity group-hover/box:opacity-100 group-focus-within/box:opacity-100">
                <div onPointerDown={(e) => drag(e, b, 'move')} title="Kasten verschieben" aria-label="Kasten verschieben" className="h-full flex-1 cursor-move" />
                <button onClick={() => page.remove(b.id)} aria-label="Kasten löschen" className="mr-1 rounded p-0.5 text-faint hover:text-danger">
                  <Trash size={12} />
                </button>
              </div>
            )}
            <div className="free-box px-3 py-1">
              <Editor
                {...page.editor(b)}
                editable={editable}
                onReady={(ed) => b.id === focus && (ed.commands.focus('end'), setFocus(null))}
              />
            </div>
            {editable && !drawing && (
              <div onPointerDown={(e) => drag(e, b, 'width')} title="Breite ändern" aria-label="Breite ändern" className="absolute -right-1 top-0 h-full w-2 cursor-ew-resize" />
            )}
          </div>
        ))}
        <svg
          aria-label={ink.length ? `Zeichnung mit ${ink.length} Strichen` : undefined}
          onPointerDown={k.down}
          className={`absolute inset-0 z-10 size-full overflow-visible ${drawing ? (k.tool === 'lasso' ? 'touch-none' : 'cursor-crosshair touch-none') : 'pointer-events-none'}`}
        >
          {strokes}
          <InkOverlay k={k} />
        </svg>
      </div>
    </div>
  )
}
