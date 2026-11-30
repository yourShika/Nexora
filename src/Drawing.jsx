import { useMemo, useRef, useState } from 'react'
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import { changeStrokes, DrawingNode, mergeStrokes, strokesOf, withIds } from './drawingnode.js'
import { InkOverlay, InkToolbar, TOOLS, useInk, useStrokes } from './Ink.jsx'

// Zeichnungs-Block in normalen Seiten, der Knoten selbst steht in drawingnode.js
export const Drawing = DrawingNode.extend({ addNodeView: () => ReactNodeViewRenderer(DrawingView) })

const BLOCK_TOOLS = TOOLS.filter((t) => t.id !== 'write')
const MIN_H = 80

function DrawingView({ node, updateAttributes, editor, getPos }) {
  const root = useRef(null)
  const area = useRef(null)
  const [height, setHeight] = useState(null) // während des Ziehens
  const editable = editor.isEditable
  const local = (e) => {
    const r = area.current.getBoundingClientRect()
    return [Math.round(e.clientX - r.left), Math.round(e.clientY - r.top)]
  }
  // Rückgängig übernimmt der Editor (Strg+Z), darum kein eigener Verlauf
  const ink = useMemo(() => withIds(strokesOf(node)), [node])
  function setInk(next, base) {
    const pos = getPos()
    const now = editor.state.doc.nodeAt(pos) // andere können währenddessen gezeichnet haben
    if (now?.type.name === 'drawing') editor.view.dispatch(changeStrokes(editor.state.tr, pos, now, mergeStrokes(strokesOf(now), base, next)))
    return withIds(next)
  }
  const k = useInk({ ink, setInk, local, editable, container: root, initialTool: 'pen' })
  const strokes = useStrokes(k.shown)
  const h = height ?? node.attrs.h

  function resize(e) {
    e.preventDefault()
    const startY = e.clientY
    let next = node.attrs.h
    const move = (ev) => setHeight((next = Math.max(MIN_H, Math.round(node.attrs.h + ev.clientY - startY))))
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      setHeight(null)
      if (next !== node.attrs.h) updateAttributes({ h: next })
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }

  return (
    <NodeViewWrapper contentEditable={false} className="drawing my-4">
      <div ref={root} className="rounded-lg border border-line">
        {editable && <InkToolbar k={k} tools={BLOCK_TOOLS} className="m-1 border-transparent bg-transparent" />}
        <div ref={area} className="relative overflow-hidden" style={{ height: h }}>
          <svg
            aria-label={`Zeichnung mit ${ink.length} Strichen`}
            onPointerDown={(e) => {
              if (!editable) return
              editor.view.focus() // damit Strg+Z im Editor den letzten Strich zurücknimmt
              k.down(e)
            }}
            className={`absolute inset-0 size-full ${editable ? (k.tool === 'lasso' ? 'touch-none' : 'cursor-crosshair touch-none') : ''}`}
          >
            {strokes}
            <InkOverlay k={k} />
          </svg>
          {!ink.length && editable && <p className="pointer-events-none absolute left-3 top-2 text-sm text-faint">Hier zeichnen</p>}
        </div>
        {editable && <div onPointerDown={resize} title="Höhe ändern" aria-label="Höhe ändern" className="h-2 cursor-ns-resize rounded-b-lg hover:bg-hover" />}
      </div>
    </NodeViewWrapper>
  )
}
