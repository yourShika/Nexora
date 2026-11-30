import { useEffect, useMemo, useRef } from 'react'
import { Play, WarningCircle } from '@phosphor-icons/react'
import { compare } from './codecheck.js'
import { collapse } from './diff.js'

// Zeilenvergleich wie im Verlauf: rot weg, grün neu
export function DiffLines({ diff, className = '' }) {
  return (
    <pre className={`overflow-auto font-mono text-xs leading-5 ${className}`}>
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
  )
}

const listed = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} und ${names.length - 3} weitere` : names.length > 1 ? `${names.slice(0, -1).join(', ')} und ${names.at(-1)}` : names[0])

// Nachfrage vor dem Ausführen oder Einfügen. block: genau dieser Code läuft danach; ask: siehe question in codecheck.js.
// Der Fokus liegt auf „Abbrechen“, damit ein zweites Enter nichts startet
export default function CodeReview({ block, ask, languages, action, onConfirm, onCancel, className = '' }) {
  const cancel = useRef(null)
  useEffect(() => cancel.current?.focus(), [])
  const { before, names, unknown, since } = ask
  const lines = useMemo(() => (before ? collapse(compare(before, block.code)) : compare(null, block.code)), [before, block])
  const language = (l) => languages?.[l] ?? l
  const who = names.length ? `${since ? 'Seitdem' : 'An dieser Seite'} ${names.length > 1 ? 'haben' : 'hat'} ${listed(names)} ${since ? 'an dieser Seite ' : ''}geschrieben.` : ''
  return (
    <div
      role="alertdialog"
      aria-label="Code prüfen"
      contentEditable={false}
      onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), e.stopPropagation(), onCancel())}
      className={`flex min-h-0 flex-col gap-2 border-t border-line px-3 py-2.5 text-sm ${className}`}
    >
      <p className="flex items-center gap-2 font-medium"><WarningCircle size={16} className="shrink-0 text-danger" /> {before ? 'Der Code ist anders als zuletzt' : 'Diesen Code hast du auf diesem PC noch nicht geprüft'}</p>
      <p className="text-muted">
        {before?.at && `Zuletzt geprüft oder ausgeführt am ${new Date(before.at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}. `}
        {who}
        {unknown && ` ${names.length ? 'Vielleicht waren es noch andere.' : 'Von wem der Code ist, lässt sich gerade nicht feststellen.'}`}
        {before && before.lang !== block.lang && ` Die Sprache war ${language(before.lang)} und ist jetzt ${language(block.lang)}.`}
      </p>
      <DiffLines diff={lines} className="max-h-80 min-h-0 rounded-md border border-line bg-[var(--code-bg)] py-1" />
      <div className="flex shrink-0 gap-2">
        <button type="button" onClick={onConfirm} className="flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 font-medium text-white dark:text-bg">
          <Play size={13} weight="fill" /> {action}
        </button>
        <button ref={cancel} type="button" onClick={onCancel} className="rounded-md px-2 py-1 text-muted hover:bg-hover">Abbrechen</button>
      </div>
    </div>
  )
}
