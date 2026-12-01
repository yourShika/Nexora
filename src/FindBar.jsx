// Suchen auf der Seite (Strg+F). Markiert wird nur in der Anzeige (CSS Custom Highlight): der Text bleibt unverändert,
// im Team wird nichts gesendet, und es geht auch auf freien Seiten und im Lesemodus
import { useCallback, useEffect, useRef, useState } from 'react'
import { CaretDown, CaretUp, X } from '@phosphor-icons/react'
import { findHits, MAX_HITS } from './find.js'

const ALL = 'fund'
const ACTIVE = 'fund-aktiv'
const BLOCK = 'p, h1, h2, h3, h4, h5, h6, pre, td, th, [data-node-view-wrapper]'
// Bedienelemente und Schreibmarken anderer gehören nicht zum Text
const SKIP = 'button, select, input, textarea, .collaboration-carets__caret, .collaboration-carets__label, [aria-hidden="true"]'

function textParts(root) {
  const parts = []
  for (const editor of root.querySelectorAll('.tiptap')) {
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
    for (let node; (node = walker.nextNode()); ) {
      const el = node.parentElement
      if (node.data && !el.closest(SKIP) && el.checkVisibility()) parts.push({ node, text: node.data, block: el.closest(BLOCK) ?? editor })
    }
  }
  return parts
}

// In die Mitte rollen, auch mitten in langen Blöcken und quer auf freien Seiten
function show(range, scroller) {
  range.startContainer.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  const r = range.getBoundingClientRect()
  const s = scroller.getBoundingClientRect()
  if (r.top < s.top + 100 || r.bottom > s.bottom - 40) scroller.scrollTop += r.top - s.top - s.height / 2
  if (r.left < s.left || r.right > s.right) scroller.scrollLeft += r.left - s.left - s.width / 2
}

// root: Ref auf den Artikel; focus: Zähler, jedes Strg+F holt den Cursor wieder ins Feld
export default function FindBar({ root, focus, initial, onClose }) {
  const [q, setQ] = useState(initial)
  const [hits, setHits] = useState([])
  const [active, setActive] = useState(0)
  const input = useRef(null)
  const back = useRef(null) // dorthin geht der Cursor beim Schließen zurück
  const marked = useRef(null) // der aktive Treffer; der Browser verschiebt ihn bei Änderungen am Text mit
  const jump = useRef(true) // nur nach eigener Eingabe rollen, nicht wenn andere schreiben

  useEffect(() => {
    if (document.activeElement !== input.current) back.current = document.activeElement
    input.current.focus()
    input.current.select()
  }, [focus])

  useEffect(() => {
    // keep: gleiche Suche nach einer Änderung am Text. Dann zählt die Stelle, nicht die wievielte sie war
    const run = (keep) => {
      const parts = textParts(root.current)
      const next = findHits(parts, q).map(({ from, to }) => {
        const range = new Range()
        range.setStart(parts[from[0]].node, from[1])
        range.setEnd(parts[to[0]].node, to[1])
        return range
      })
      const old = keep && marked.current?.startContainer.isConnected ? marked.current : null
      const at = old ? next.findIndex((r) => r.compareBoundaryPoints(Range.START_TO_START, old) >= 0) : 0
      setHits(next)
      setActive(at < 0 ? Math.max(0, next.length - 1) : at)
    }
    run(false)
    // Während jemand schreibt, neu suchen
    let timer
    const watch = new MutationObserver(() => (clearTimeout(timer), (timer = setTimeout(() => run(true), 200))))
    watch.observe(root.current, { subtree: true, childList: true, characterData: true })
    return () => (watch.disconnect(), clearTimeout(timer))
  }, [q, root])

  useEffect(() => {
    CSS.highlights.set(ALL, new Highlight(...hits))
    marked.current = hits[active] ?? null
    const on = new Highlight(...(hits[active] ? [hits[active]] : []))
    on.priority = 1
    CSS.highlights.set(ACTIVE, on)
    if (jump.current && hits[active]) show(hits[active], root.current.parentElement)
    jump.current = false
  }, [hits, active, root])
  useEffect(() => () => (CSS.highlights.delete(ALL), CSS.highlights.delete(ACTIVE)), [])

  const go = useCallback((step) => {
    if (!hits.length) return
    jump.current = true
    if (hits.length === 1) return show(hits[0], root.current.parentElement)
    setActive((a) => (a + step + hits.length) % hits.length)
  }, [hits, root])
  function close() {
    onClose()
    if (back.current?.isConnected) back.current.focus({ preventScroll: true })
  }

  const button = 'grid size-7 place-items-center rounded-md text-muted hover:bg-hover hover:text-text disabled:opacity-40'
  return (
    <div className="sticky left-0 top-12 z-10 h-0">
      <div
        role="search" aria-label="Auf der Seite suchen"
        onKeyDown={(e) => {
          if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), close()) // beendet nicht auch den Fokus-Modus
          else if (e.key === 'F3' || (e.key === 'Enter' && e.target === input.current)) (e.preventDefault(), go(e.shiftKey ? -1 : 1))
        }}
        className="absolute right-5 top-1 flex items-center gap-1 rounded-lg border border-line bg-raised p-1.5 shadow-[var(--shadow)]"
      >
        <input
          ref={input} value={q} aria-label="Suchbegriff" placeholder="Auf der Seite suchen"
          onChange={(e) => ((jump.current = true), setQ(e.target.value), setActive(0))}
          className="w-52 rounded-md bg-transparent px-2 py-1 outline-none placeholder:text-faint"
        />
        <span role="status" className="min-w-16 px-1 text-center text-xs tabular-nums text-muted">
          {!q.trim() ? '' : !hits.length ? 'Kein Treffer' : `${active + 1} von ${hits.length}${hits.length === MAX_HITS ? '+' : ''}`}
        </span>
        <button aria-label="Voriger Treffer" title="Voriger Treffer (Umschalt+Enter)" disabled={!hits.length} onClick={() => go(-1)} className={button}><CaretUp size={14} /></button>
        <button aria-label="Nächster Treffer" title="Nächster Treffer (Enter)" disabled={!hits.length} onClick={() => go(1)} className={button}><CaretDown size={14} /></button>
        <button aria-label="Suche schließen" title="Schließen (Esc)" onClick={close} className={button}><X size={14} /></button>
      </div>
    </div>
  )
}
