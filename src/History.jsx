import { useEffect, useMemo, useState } from 'react'
import { ArrowCounterClockwise, ClockCounterClockwise, PencilSimpleLine, X } from '@phosphor-icons/react'
import * as db from './db.js'
import { collapse, diffLines } from './diff.js'
import { readable } from './free.js'
import { team as teamSync } from './team.js'

const when = (iso) => {
  const d = new Date(iso)
  const today = new Date().toDateString() === d.toDateString()
  return today ? `Heute, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}` : d.toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })
}

// Verlauf einer Seite: frühere Fassungen des Textes (Unterschied zum jetzigen Stand, Zurückholen) und dazwischen
// alles andere, was sich geändert hat (Umbenennen, Verschieben, Felder, Sperren, Papierkorb …) aus der Tabelle activity.
// team: ID des Team-Notizbuchs. Dann kommen die Fassungen mit Namen vom Server, ältere aus der Zeit davor von diesem PC;
// ohne Verbindung nur die von diesem PC. Der Text einer Fassung vom Server wird erst beim Auswählen geholt
export default function History({ nodeId, team = null, canRestore = true, current, onRestore, onClose }) {
  const [list, setList] = useState(null)
  const [changes, setChanges] = useState([])
  const [sel, setSel] = useState(null)
  const [note, setNote] = useState('')
  const [problem, setProblem] = useState('')

  useEffect(() => {
    let alive = true
    const load = async () => {
      const local = await db.versions(nodeId)
      if (!team) return [local, '']
      try {
        const { versions } = await teamSync.api('GET', `/api/notebooks/${encodeURIComponent(team)}/versions?node=${encodeURIComponent(nodeId)}`)
        const first = versions.at(-1)?.created_at
        return [[...versions.map((v) => ({ ...v, shared: true })), ...local.filter((v) => !first || v.created_at < first)], '']
      } catch (e) {
        return [local, e.offline ? 'Ohne Verbindung siehst du nur die Fassungen von diesem PC.' : `Der gemeinsame Verlauf lässt sich nicht laden: ${e.message}`]
      }
    }
    load().then(([v, text]) => alive && (setList(v), setNote(text), setSel(v[0] ?? null)), () => alive && setList([]))
    db.activity(nodeId).then((a) => setChanges(a.filter((x) => x.kind === 'change')), () => {})
    return () => {
      alive = false
    }
  }, [nodeId, team])

  // Text der ausgewählten Fassung vom Server holen
  useEffect(() => {
    setProblem('')
    if (!sel?.shared || sel.body !== undefined) return
    let alive = true
    teamSync.api('GET', `/api/notebooks/${encodeURIComponent(team)}/version?id=${sel.id}`).then(
      (v) => {
        if (!alive) return
        const full = { ...sel, body: v.body }
        setList((l) => l.map((x) => (x === sel ? full : x)))
        setSel(full)
      },
      (e) => alive && setProblem(`Diese Fassung lässt sich nicht laden: ${e.message}`),
    )
    return () => {
      alive = false
    }
  }, [sel, team])

  // je Fassung: was danach dazukam und wegfiel (zur nächstneueren, die neueste zum jetzigen Stand); höchstens 30
  const counts = useMemo(() => {
    const out = new Map()
    ;(list ?? []).slice(0, 30).forEach((v, i) => {
      if (v.body === undefined || (i && list[i - 1].body === undefined)) return // noch nicht geholt
      const d = diffLines(readable(v.body), readable(i ? list[i - 1].body : current))
      out.set(v.id, [d.filter((x) => x.type === 'add').length, d.filter((x) => x.type === 'del').length])
    })
    return out
  }, [list, current])
  const timeline = useMemo(
    () => [...(list ?? []).map((v) => ({ ...v, version: true })), ...changes].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)),
    [list, changes],
  )

  const diff = useMemo(() => (sel?.body !== undefined ? collapse(diffLines(readable(sel.body), readable(current))) : []), [sel, current])
  const changed = diff.filter((d) => d.type === 'add' || d.type === 'del').length

  return (
    <aside aria-label="Verlauf" className="anim-panel flex w-[26rem] shrink-0 flex-col border-l border-line bg-side">
      <div className="flex h-12 shrink-0 items-center justify-between px-4">
        <h2 className="font-semibold">Verlauf</h2>
        <button aria-label="Schließen" onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-text"><X size={16} /></button>
      </div>
      {list === null ? null : !timeline.length ? (
        <p className="px-4 text-muted">{note && <span className="mb-2 block">{note}</span>}Noch nichts im Verlauf. Beim Bearbeiten legt Nexora höchstens alle 10 Minuten eine Fassung an und hebt sie 90 Tage auf; Umbenennen, Verschieben und Felder stehen sofort hier.</p>
      ) : (
        <>
          {note && <p className="px-4 pb-2 text-sm text-muted">{note}</p>}
          <ul aria-label="Verlauf" className="max-h-72 shrink-0 overflow-y-auto border-b border-line px-2 pb-2">
            {timeline.map((v) =>
              v.version ? (
                <li key={`${v.shared ? 's' : 'v'}${v.id}`}>
                  <button
                    aria-pressed={sel?.id === v.id && sel?.shared === v.shared}
                    onClick={() => setSel(v)}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${sel?.id === v.id && sel?.shared === v.shared ? 'bg-accent-soft' : 'hover:bg-hover'}`}
                  >
                    <ClockCounterClockwise size={14} className="shrink-0 text-faint" />
                    <span className="min-w-0 flex-1">
                      {when(v.created_at)}
                      {v.authors?.length > 0 && <span className="block truncate text-xs text-muted" title={v.authors.join(', ')}>Von {v.authors.join(', ')}</span>}
                      {team && !v.shared && <span className="block text-xs text-faint">Von diesem PC</span>}
                    </span>
                    {counts.has(v.id) && (counts.get(v.id)[0] || counts.get(v.id)[1]) ? (
                      <span className="text-xs tabular-nums" title="Zeilen, die danach dazukamen / wegfielen">
                        <span className="text-accent">+{counts.get(v.id)[0]}</span> <span className="text-danger">−{counts.get(v.id)[1]}</span>
                      </span>
                    ) : null}
                  </button>
                </li>
              ) : (
                <li key={`a${v.id}`} className="flex items-start gap-2 px-2 py-1.5 text-sm">
                  <PencilSimpleLine size={14} className="mt-0.5 shrink-0 text-faint" />
                  <span className="min-w-0 flex-1 text-muted">{v.author && <span className="font-medium text-text">{v.author}: </span>}{v.text}</span>
                  <time className="shrink-0 text-xs text-faint">{when(v.created_at)}</time>
                </li>
              ),
            )}
          </ul>
          {sel && sel.body === undefined && (problem ? <p role="alert" className="px-4 py-3 text-danger">{problem}</p> : <p role="status" className="px-4 py-3 text-muted">Fassung wird geladen …</p>)}
          {sel && sel.body !== undefined && (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-2">
                <span className="text-xs text-muted">
                  {changed ? <>Rot nur in dieser Fassung, grün seitdem dazugekommen</> : 'Gleich wie jetzt'}
                </span>
                <button
                  onClick={() => onRestore(sel)}
                  disabled={!changed || !canRestore}
                  className="flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-2.5 py-1 font-medium text-white disabled:opacity-50 dark:text-bg"
                >
                  <ArrowCounterClockwise size={15} /> Wiederherstellen
                </button>
              </div>
              <pre className="flex-1 overflow-auto px-2 pb-6 font-mono text-xs leading-5">
                {diff.map((d, i) =>
                  d.type === 'gap' ? (
                    <div key={i} className="px-2 py-0.5 text-faint">… {d.count} unveränderte Zeilen</div>
                  ) : (
                    <div
                      key={i}
                      className={`whitespace-pre-wrap break-words px-2 ${d.type === 'del' ? 'bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-danger' : d.type === 'add' ? 'bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]' : 'text-muted'}`}
                    >
                      {d.type === 'del' ? '− ' : d.type === 'add' ? '+ ' : '  '}{d.text || ' '}
                    </div>
                  ),
                )}
              </pre>
            </>
          )}
        </>
      )}
    </aside>
  )
}
