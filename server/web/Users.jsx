// Konten und Einladungen an einer Stelle
import { useState } from 'react'
import { CaretDown, CaretRight, EnvelopeSimple } from '@phosphor-icons/react'
import Select from '../../src/Select.jsx'
import { api } from './api.js'
import { Button, Confirm, CopyField, dateTime, Dialog, Field, LoadError, Loading, Note, Page, ROLES, useLoad } from './ui.jsx'

const ROLE_OPTIONS = Object.entries(ROLES)
const ROW = 'grid gap-3 border-t border-line py-3 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center'

export default function Users({ me, onMeChanged }) {
  const [data, error, reload] = useLoad(() => api('GET', '/api/admin/users'))
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState(null) // { kind: 'invite' | 'link' | 'confirm', … }
  const [open, setOpen] = useState(null) // Konto, dessen Geräte zu sehen sind
  const close = () => setDialog(null)
  const hit = (...texts) => texts.some((t) => t?.toLowerCase().includes(query.trim().toLowerCase()))

  // Ändern, Liste neu laden; betrifft es die eigene Rolle, lädt die ganze Seite sie neu
  async function change(user, patch) {
    await api('PATCH', `/api/admin/users/${user.id}`, patch)
    if (user.id === me.id) return onMeChanged()
    await reload()
  }
  async function act(method, path) {
    const result = await api(method, `/api/admin/invitations/${path}`)
    await reload()
    return result
  }
  const ask = (options) => setDialog({ kind: 'confirm', ...options })

  function askRole(u, role) {
    const self = u.id === me.id ? ' Du verlierst damit selbst den Zugang zur Verwaltung.' : ''
    ask({
      title: `${u.name}: ${ROLES[role]}`,
      text: role === 'admin' ? `${u.name} kann danach Benutzer, Rechte, E-Mail und Sicherung verwalten.` : `${u.name} kann danach nichts mehr verwalten.${self}`,
      action: 'Rolle ändern',
      danger: role !== 'admin',
      run: () => change(u, { role }),
    })
  }
  function askBlock(u) {
    ask({
      title: `${u.name} sperren`,
      text: `${u.name} kommt ab sofort nicht mehr auf den Server, auch mit laufender Anmeldung. ${u.id === me.id ? 'Das betrifft dein eigenes Konto. Nur ein anderer Administrator kann die Sperre aufheben.' : 'Du kannst die Sperre jederzeit aufheben.'}`,
      action: 'Sperren',
      danger: true,
      run: () => change(u, { status: 'blocked' }),
    })
  }

  const askDevice = (u, d) => ask({
    title: 'Gerät abmelden',
    text: `${d.name || 'Dieser PC'} muss sich bei Nexora neu anmelden, ${u.name} kann das selbst tun. Die Kopien der Team-Notizbücher bleiben auf dem PC. Ist er verloren oder in fremden Händen, sperre stattdessen das Konto.`,
    action: 'Abmelden',
    danger: true,
    run: async () => (await api('DELETE', `/api/admin/users/${u.id}/devices/${d.id}`), await reload()),
  })

  const invitations = data?.invitations.filter((i) => hit(i.email, i.accountName, i.accountEmail)) ?? []
  const users = data?.users.filter((u) => hit(u.name, u.email)) ?? []

  return (
    <Page title="Benutzer" actions={<Button kind="primary" onClick={() => setDialog({ kind: 'invite' })}><EnvelopeSimple size={18} aria-hidden /> Person einladen</Button>}>
      {error ? <LoadError error={error} onRetry={reload} /> : !data ? <Loading /> : (
        <div className="grid gap-8">
          <Field label="Suchen" type="search" value={query} onChange={(e) => setQuery(e.target.value)} help="Name oder E-Mail-Adresse" autoComplete="off" />
          {invitations.length > 0 && (
            <section aria-labelledby="einladungen">
              <h2 id="einladungen" className="mb-1 text-base font-semibold">Einladungen</h2>
              <ul>{invitations.map((i) => <Invitation key={i.id} i={i} act={act} ask={ask} onLink={(result) => setDialog({ kind: 'link', result })} />)}</ul>
            </section>
          )}
          <section aria-labelledby="konten">
            <h2 id="konten" className="mb-1 text-base font-semibold">Konten</h2>
            {users.length === 0 && <p className="py-3 text-muted">Kein Konto passt zu dieser Suche.</p>}
            <ul>
              {users.map((u) => {
                const devices = data.devices.filter((d) => d.userId === u.id)
                const on = open === u.id
                const Caret = on ? CaretDown : CaretRight
                return (
                <li key={u.id} className={ROW}>
                  <div className="min-w-0">
                    <p className="truncate font-medium">{u.name}{u.id === me.id && <span className="font-normal text-muted"> (du)</span>}</p>
                    <p className="break-words text-muted">{u.email ?? 'Keine Adresse bekannt'}</p>
                    <p className={u.status === 'blocked' ? 'text-danger' : 'text-muted'}>{u.status === 'blocked' ? 'Gesperrt' : `Zuletzt da: ${dateTime(u.lastSeen)}`}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {devices.length > 0 && (
                      <Button aria-expanded={on} aria-controls={`geraete-${u.id}`} aria-label={`Geräte von ${u.name}: ${devices.length}`} onClick={() => setOpen(on ? null : u.id)}><Caret size={16} aria-hidden /> Geräte ({devices.length})</Button>
                    )}
                    <Select aria-label={`Rolle von ${u.name}`} value={u.role} onChange={(e) => askRole(u, e.target.value)} className="min-h-9 w-40 rounded-md border border-line bg-raised px-3 py-1.5">
                      {ROLE_OPTIONS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                    </Select>
                    {u.status === 'blocked'
                      ? <Button aria-label={`${u.name} entsperren`} onClick={() => ask({ title: `${u.name} entsperren`, text: `${u.name} kommt wieder auf den Server, als ${ROLES[u.role]}.`, action: 'Entsperren', run: () => change(u, { status: 'active' }) })}>Entsperren</Button>
                      : <Button aria-label={`${u.name} sperren`} onClick={() => askBlock(u)}>Sperren</Button>}
                  </div>
                  {on && devices.length > 0 && (
                    <ul id={`geraete-${u.id}`} className="rounded-lg border border-line px-4 sm:col-span-2">
                      {devices.map((d) => (
                        <li key={d.id} className={ROW}>
                          <div className="min-w-0">
                            <p className="break-words font-medium">{d.name || 'PC ohne Namen'}</p>
                            <p className="text-muted">{d.version ? `Nexora ${d.version}, zuletzt` : 'Zuletzt'} aktiv {dateTime(d.lastSeen)}</p>
                            <p className="text-muted">Erfasst seit {dateTime(d.firstSeen)}</p>
                          </div>
                          <Button aria-label={`${d.name || 'PC ohne Namen'} von ${u.name} abmelden`} onClick={() => askDevice(u, d)}>Abmelden</Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
                )
              })}
            </ul>
          </section>
        </div>
      )}
      {dialog?.kind === 'invite' && <Invite onClose={close} onDone={(result) => (setDialog({ kind: 'link', result }), reload())} />}
      {dialog?.kind === 'link' && <InviteLink result={dialog.result} onClose={close} />}
      {dialog?.kind === 'confirm' && <Confirm {...dialog} onClose={close} />}
    </Page>
  )
}

function Invitation({ i, act, ask, onLink }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function resend() {
    setBusy(true)
    setError('')
    try {
      onLink(await act('POST', `${i.id}/resend`))
    } catch (e) {
      setError(e.message)
    }
    setBusy(false)
  }
  const waiting = i.status === 'pending'
  const state = waiting
    ? `Angenommen von ${i.accountName} (${i.accountEmail ?? 'ohne Adresse'}), nicht vom eingeladenen Konto. Bitte prüfen.`
    : i.status === 'expired' ? `Abgelaufen am ${dateTime(i.expiresAt)}` : `Gültig bis ${dateTime(i.expiresAt)}${i.sentAt ? ', Mail verschickt' : ', keine Mail verschickt'}`
  return (
    <li className={ROW}>
      <div className="min-w-0">
        <p className="break-words font-medium">{i.email}</p>
        <p className="text-muted">{ROLES[i.role]}, eingeladen von {i.invitedBy ?? 'unbekannt'}</p>
        <p className={waiting ? 'text-accent' : 'text-muted'}>{state}</p>
        {i.sendError && <p className="text-danger">{i.sendError}</p>}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {waiting ? (
          <>
            <Button kind="primary" onClick={() => ask({ title: 'Einladung bestätigen', text: `${i.accountName} (${i.accountEmail ?? 'ohne Adresse'}) bekommt Zugang als ${ROLES[i.role]}. Eingeladen war ${i.email}.`, action: 'Bestätigen', run: () => act('POST', `${i.id}/confirm`) })}>Bestätigen</Button>
            <Button onClick={() => ask({ title: 'Einladung ablehnen', text: `${i.accountName} bekommt keinen Zugang. Der Link gilt nicht mehr.`, action: 'Ablehnen', danger: true, run: () => act('DELETE', i.id) })}>Ablehnen</Button>
          </>
        ) : (
          <>
            <Button busy={busy} aria-label={`Einladung an ${i.email} erneut senden`} onClick={resend}>Erneut senden</Button>
            <Button aria-label={`Einladung an ${i.email} zurückziehen`} onClick={() => ask({ title: 'Einladung zurückziehen', text: `Der Link an ${i.email} gilt dann nicht mehr.`, action: 'Zurückziehen', danger: true, run: () => act('DELETE', i.id) })}>Zurückziehen</Button>
          </>
        )}
      </div>
    </li>
  )
}

function Invite({ onClose, onDone }) {
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('member')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onDone(await api('POST', '/api/admin/invitations', { email, role }))
    } catch (err) {
      setError(err)
      setBusy(false)
    }
  }
  return (
    <Dialog title="Person einladen" busy={busy} onClose={onClose}>
      <form noValidate onSubmit={submit} className="grid gap-4">
        <Field label="E-Mail-Adresse" type="email" autoFocus autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} error={error?.fields?.email} help="Am besten der Anmeldename bei Microsoft. Meldet sich ein anderes Konto an, musst du es bestätigen." />
        <Field label="Rolle" options={ROLE_OPTIONS} value={role} onChange={(e) => setRole(e.target.value)} error={error?.fields?.role} help="Administratoren verwalten Benutzer und Einstellungen." />
        {error && !Object.keys(error.fields ?? {}).length && <Note kind="error">{error.message}</Note>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>Abbrechen</Button>
          <Button type="submit" kind="primary" busy={busy}>{busy ? 'Wird gesendet' : 'Einladen'}</Button>
        </div>
      </form>
    </Dialog>
  )
}

function InviteLink({ result, onClose }) {
  const { invitation, link, mailed, mailError } = result
  return (
    <Dialog title="Einladung erstellt" onClose={onClose}>
      <div className="grid gap-4">
        {mailed ? <Note kind="ok">Die Mail an {invitation.email} ist verschickt.</Note>
          : mailError ? <Note kind="error">Die Mail an {invitation.email} ging nicht raus. {mailError} Schick den Link selbst.</Note>
            : <Note>Es ist kein Mailserver eingerichtet. Schick den Link selbst an {invitation.email}.</Note>}
        <CopyField label="Link zur Einladung" value={link} help={`${invitation.role === 'admin' ? 'Die Einladung wird im Browser angenommen.' : 'Der Link führt zum Download von Nexora. Die Einladung gilt, sobald sich die Person mit dieser Adresse anmeldet.'} Sie gilt einmal und bis ${dateTime(invitation.expiresAt)}. Der Link wird nur jetzt angezeigt.`} />
        <div className="flex justify-end"><Button kind="primary" onClick={onClose}>Fertig</Button></div>
      </div>
    </Dialog>
  )
}
