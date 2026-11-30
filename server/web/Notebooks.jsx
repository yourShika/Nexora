// Team-Notizbücher: eigene und geteilte mit ihren Rechten, für Admins dazu alle mit Inhaberwechsel (ohne Inhalte)
import { useState } from 'react'
import { CaretDown, CaretRight } from '@phosphor-icons/react'
import Shares, { LEVELS } from '../../src/Shares.jsx'
import { api } from './api.js'
import { Button, Dialog, Field, LoadError, Loading, Note, Page, useLoad } from './ui.jsx'

export default function Notebooks({ me }) {
  const admin = me.role === 'admin'
  const [mine, error, reload] = useLoad(async () => (await api('GET', '/api/notebooks')).notebooks)
  const [all, allError, reloadAll] = useLoad(async () => (admin ? (await api('GET', '/api/admin/notebooks')).notebooks : []))
  const [open, setOpen] = useState(null)
  const [transfer, setTransfer] = useState(null)
  const changed = () => (reload(), reloadAll())

  return (
    <Page title="Notizbücher">
      {error ? <LoadError error={error} onRetry={reload} /> : !mine ? <Loading rows={3} /> : mine.length === 0 ? (
        <p className="max-w-[65ch] text-muted">
          Noch keine Team-Notizbücher. Teile eins in der Desktop-App: Rechtsklick auf das Notizbuch, dann „Teilen …“. Danach vergibst du hier oder in der App Rechte.
        </p>
      ) : (
        <ul>
          {mine.map((n) => {
            const on = open === n.id
            const Caret = on ? CaretDown : CaretRight
            return (
              <li key={n.id} className="border-t border-line py-3 first:border-t-0">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="break-words font-medium">{n.title || 'Ohne Titel'}</p>
                    <p className="text-muted">{n.isOwner ? 'Du bist Inhaber' : `Inhaber: ${n.owner ?? 'Unbekannt'}. Dein Recht: ${LEVELS[n.level]}`}</p>
                  </div>
                  {n.level === 'manage' && (
                    <Button aria-expanded={on} aria-controls={`rechte-${n.id}`} onClick={() => setOpen(on ? null : n.id)}><Caret size={16} aria-hidden /> Rechte</Button>
                  )}
                </div>
                {on && n.level === 'manage' && (
                  <div id={`rechte-${n.id}`} className="mt-3 rounded-lg border border-line p-4"><Shares id={n.id} api={api} onChange={changed} /></div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {admin && (
        <section className="mt-10">
          <h2 className="mb-1 text-lg font-semibold">Alle Team-Notizbücher</h2>
          <p className="mb-4 max-w-[65ch] text-muted">Als Administrator siehst du Name, Inhaber und Rechte, aber keine Inhalte. Den Inhaber kannst du wechseln, zum Beispiel wenn jemand ausscheidet.</p>
          {allError ? <LoadError error={allError} onRetry={reloadAll} /> : !all ? <Loading rows={3} /> : all.length === 0 ? <p className="text-muted">Es wird noch kein Notizbuch geteilt.</p> : (
            <ul>
              {all.map((n) => (
                <li key={n.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line py-3 first:border-t-0">
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="break-words font-medium">{n.title || 'Ohne Titel'}</p>
                    <p className="break-words text-muted">Inhaber: {n.owner.name}</p>
                    <p className="break-words text-muted">{n.shares.length ? n.shares.map((s) => `${s.kind === 'group' ? 'Gruppe ' : ''}${s.name}: ${LEVELS[s.level]}`).join(', ') : 'Für niemanden sonst freigegeben'}</p>
                  </div>
                  <Button onClick={() => setTransfer(n)}>Inhaber wechseln</Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {transfer && <Transfer notebook={transfer} onClose={() => setTransfer(null)} onDone={changed} />}
    </Page>
  )
}

function Transfer({ notebook, onClose, onDone }) {
  const [users, error, reload] = useLoad(async () => (await api('GET', '/api/people')).users.filter((u) => u.id !== notebook.owner.id))
  const [user, setUser] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  async function save() {
    setBusy(true)
    setFailed('')
    try {
      await api('PUT', `/api/admin/notebooks/${encodeURIComponent(notebook.id)}/owner`, { user })
      onDone()
      onClose()
    } catch (e) {
      setFailed(e.message)
      setBusy(false)
    }
  }
  return (
    <Dialog title={`Inhaber von „${notebook.title || 'Ohne Titel'}“ wechseln`} busy={busy} onClose={onClose}>
      <div className="grid gap-4">
        <p>Wer Inhaber wird, sieht den Inhalt und hat alle Rechte. {notebook.owner.name} behält das Recht „Verwalten“, bis es entzogen wird.</p>
        {error ? <LoadError error={error} onRetry={reload} /> : !users ? <Loading rows={1} /> : users.length === 0 ? <p className="text-muted">Es gibt noch keine weiteren aktiven Konten.</p> : (
          <Field label="Neuer Inhaber" options={[['', 'Auswählen'], ...users.map((u) => [u.id, u.email ? `${u.name} (${u.email})` : u.name])]} value={user} onChange={(e) => setUser(e.target.value)} />
        )}
        {failed && <Note kind="error">{failed}</Note>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>Abbrechen</Button>
          <Button kind="primary" busy={busy} disabled={!user} onClick={save}>Inhaber wechseln</Button>
        </div>
      </div>
    </Dialog>
  )
}
