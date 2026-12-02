// Einstellungen des Servers. Jeder Abschnitt speichert für sich; angezeigt wird immer der Stand vom Server
import { useState } from 'react'
import { api } from './api.js'
import { Button, Confirm, dateTime, Field, LoadError, Loading, Note, Page, size, useLoad } from './ui.jsx'

export default function Settings({ me }) {
  const [data, error, reload, setData] = useLoad(() => api('GET', '/api/admin/settings'))
  return (
    <Page title="Einstellungen">
      {error ? <LoadError error={error} onRetry={reload} /> : !data ? <Loading /> : (
        <div className="grid gap-12">
          {!data.publicUrl && <Note kind="error">In der .env fehlt NEXORA_PUBLIC_URL. Ohne die Adresse des Servers lassen sich keine Einladungen anlegen.</Note>}
          <Access data={data} onSaved={setData} />
          <Mail data={data} onSaved={setData} email={me.email ?? ''} />
          <Backup data={data} onSaved={setData} />
          <Logs data={data} onSaved={setData} />
          <Files data={data} onSaved={setData} />
        </div>
      )}
    </Page>
  )
}

// Formular eines Abschnitts: Werte, Fehler je Feld, "Gespeichert"
function useSection(name, initial, onSaved) {
  const [v, setV] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [saved, setSaved] = useState(false)
  const set = (key, value) => (setV((old) => ({ ...old, [key]: value })), setSaved(false))
  async function store(extra) {
    const data = await api('PUT', `/api/admin/settings/${name}`, { ...v, ...extra })
    onSaved(data)
    setV({ ...data[name], ...(name === 'smtp' && { password: '' }) })
    setError(null)
    setSaved(true)
  }
  async function submit(e) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await store()
    } catch (err) {
      setError(err)
    }
    setBusy(false)
  }
  return {
    v, set, submit, store, saved, error, clearError: () => setError(null),
    text: (key) => ({ value: v[key], onChange: (e) => set(key, e.target.value), error: error?.fields?.[key] }),
    // Leeres Feld bleibt leer und wird vom Server als Fehler gemeldet, nicht still zu 0
    number: (key) => ({ type: 'number', inputMode: 'numeric', value: v[key] ?? '', onChange: (e) => set(key, e.target.value === '' ? null : Number(e.target.value)), error: error?.fields?.[key] }),
    footer: (
      <>
        {error && <Note kind="error">{error.message}</Note>}
        {saved && <Note kind="ok">Gespeichert. Die Änderung gilt ab sofort.</Note>}
        <div><Button type="submit" kind="primary" busy={busy}>{busy ? 'Wird gespeichert' : 'Speichern'}</Button></div>
      </>
    ),
  }
}

function Section({ title, text, onSubmit, children, after }) {
  return (
    <section aria-label={title}>
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="mb-5 max-w-[65ch] text-muted">{text}</p>
      <form noValidate onSubmit={onSubmit} className="grid max-w-2xl gap-5">{children}</form>
      {after}
    </section>
  )
}

function Access({ data, onSaved }) {
  const f = useSection('access', data.access, onSaved)
  return (
    <Section title="Zugang" text="Legt fest, wer sich auf diesem Server anmelden darf. Bestehende und gesperrte Konten bleiben, wie sie sind." onSubmit={f.submit}>
      <Field label="Wer darf auf den Server?" options={[['invited', 'Nur eingeladene Personen'], ['entra', 'Alle, die Entra zulässt']]} {...f.text('mode')} help={f.v.mode === 'entra' ? `Jedes Konto, das sich bei der Entra-App anmelden darf, wird beim ersten Mal Mitglied. Begrenze den Kreis in Entra. Zum Installieren gibst du ihnen diese Adresse: ${location.origin}/app` : 'Neue Personen brauchen eine Einladung. Mitglieder müssen sie nicht im Browser annehmen: Sie gilt, sobald sie sich mit der eingeladenen Adresse anmelden.'} />
      <Field label="Einladungen gelten (Tage)" min={1} max={60} className="max-w-56" {...f.number('inviteDays')} help="Gilt für neue und erneut gesendete Einladungen." />
      {f.footer}
    </Section>
  )
}

function Mail({ data, onSaved, email }) {
  const f = useSection('smtp', { ...data.smtp, password: '' }, onSaved)
  const [to, setTo] = useState(email)
  const [test, setTest] = useState({})
  async function sendTest(e) {
    e.preventDefault()
    setTest({ busy: true })
    try {
      await api('POST', '/api/admin/mail-test', { to })
      setTest({ ok: `Die Testmail an ${to.trim()} ist verschickt.` })
    } catch (error) {
      setTest({ error })
    }
  }
  return (
    <Section
      title="E-Mail" text="Über diesen SMTP-Server verschickt Nexora Einladungen. Bleibt der Server leer, kopierst du den Link zur Einladung selbst." onSubmit={f.submit}
      after={data.smtp.host && (
        <form noValidate onSubmit={sendTest} className="mt-6 grid max-w-2xl gap-4 border-t border-line pt-6">
          <Field label="Testmail an" type="email" value={to} onChange={(e) => setTo(e.target.value)} error={test.error?.fields?.to} help="Benutzt die gespeicherten Angaben. Speichere Änderungen vorher." />
          {test.ok && <Note kind="ok">{test.ok}</Note>}
          {test.error && !test.error.fields?.to && <Note kind="error">{test.error.message}</Note>}
          <div><Button type="submit" busy={test.busy}>{test.busy ? 'Wird gesendet' : 'Testmail senden'}</Button></div>
        </form>
      )}
    >
      {!data.hasSecretKey && <Note>In der .env fehlt NEXORA_SECRET_KEY. Ein Mailserver ohne Anmeldung geht, ein Passwort lässt sich nicht speichern.</Note>}
      <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Field label="Server" autoComplete="off" spellCheck={false} {...f.text('host')} />
        <Field label="Port" min={1} max={65535} {...f.number('port')} />
      </div>
      <Field label="Verschlüsselung" options={[['starttls', 'STARTTLS (meist Port 587)'], ['tls', 'TLS von Anfang an (meist Port 465)'], ['none', 'Keine, nur ohne Anmeldung im eigenen Netz']]} {...f.text('security')} />
      <Field label="Absender" type="email" autoComplete="off" {...f.text('from')} />
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Benutzername" autoComplete="off" spellCheck={false} {...f.text('user')} help="Leer lassen, wenn der Server keine Anmeldung braucht." />
        <Field label="Passwort" type="password" autoComplete="new-password" {...f.text('password')} help={data.smtp.hasPassword ? 'Ist gespeichert. Leer lassen, um es zu behalten.' : 'Wird verschlüsselt gespeichert und nie wieder angezeigt.'} />
      </div>
      {f.footer}
    </Section>
  )
}

function Backup({ data, onSaved }) {
  const f = useSection('backup', data.backup, onSaved)
  const [run, setRun] = useState({})
  const last = data.backupLast
  async function now() {
    setRun({ busy: true })
    try {
      onSaved(await api('POST', '/api/admin/backup'))
      setRun({ ok: true })
    } catch (error) {
      setRun({ error })
    }
  }
  return (
    <Section
      title="Sicherung" text="Sichert die Datenbank in den Ordner backups im Datenverzeichnis. Kopiere sie zusätzlich auf ein anderes System, denn sie liegt auf demselben Volume." onSubmit={f.submit}
      after={(
        <div className="mt-6 grid max-w-2xl gap-4 border-t border-line pt-6">
          <p className={last && !last.ok ? 'text-danger' : ''}>
            {!last ? 'Es gibt noch keine Sicherung.' : last.ok ? `Letzte Sicherung: ${dateTime(last.at)}, ${size(last.size)}. Vorhanden: ${data.backupCount}.` : `Letzte Sicherung fehlgeschlagen: ${dateTime(last.at)}. ${last.error}`}
          </p>
          {run.ok && <Note kind="ok">Die Sicherung ist fertig.</Note>}
          {run.error && <Note kind="error">{run.error.message}</Note>}
          <div><Button busy={run.busy} onClick={now}>{run.busy ? 'Wird gesichert' : 'Jetzt sichern'}</Button></div>
        </div>
      )}
    >
      <label className="flex min-h-9 items-center gap-3 font-medium">
        <input type="checkbox" checked={f.v.enabled} onChange={(e) => f.set('enabled', e.target.checked)} className="size-4 accent-[var(--accent)]" />
        Jeden Tag automatisch sichern
      </label>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Uhrzeit" type="time" {...f.text('time')} help={`Zeitzone des Servers: ${data.timeZone}. War der Server aus, holt er die Sicherung nach.`} />
        <Field label="Aufbewahren (Anzahl)" min={1} max={365} {...f.number('keep')} help="Ältere Sicherungen werden beim nächsten Lauf gelöscht." />
      </div>
      {f.footer}
    </Section>
  )
}

function Files({ data, onSaved }) {
  const f = useSection('files', data.files, onSaved)
  const [ask, setAsk] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState(null)
  const r = data.fileReport
  const items = (n, one, many) => (n === 1 ? `1 ${one}` : `${n} ${many}`)
  const any = r.unused.files > 0 || r.spare.count > 0
  // Nur, was es gibt: „1 Datei (293 KB) vom Server und 2 Kopien (1 MB) aus den Sicherungen“
  const what = [
    r.unused.files && `${items(r.unused.files, 'Datei', 'Dateien')} (${size(r.unused.bytes)}) vom Server`,
    r.spare.count && `${items(r.spare.count, 'Kopie', 'Kopien')} (${size(r.spare.bytes)}) aus den Sicherungen`,
  ].filter(Boolean).join(' und ')
  async function clean() {
    try {
      onSaved(await api('POST', '/api/admin/files/clean', { confirmed: { unused: r.unused.count, files: r.unused.files, spare: r.spare.count } }))
      setDone(true)
    } catch (e) {
      // Haben sich die Zahlen geändert, zeigt der Server die neuen; nichts ist gelöscht
      if (e.code === 'confirm_delete') onSaved({ ...data, fileReport: e.report })
      throw e
    }
  }
  return (
    <Section
      title="Bilder und Anhänge" text="Bilder und Anhänge der Team-Notizbücher bleiben auf dem Server, bis du sie hier löschst. Gelöscht wird nur, was keine Seite, kein Papierkorb und keine frühere Fassung mehr nutzt." onSubmit={f.submit}
      after={(
        <div className="mt-6 grid max-w-2xl gap-4 border-t border-line pt-6">
          <p>
            Auf dem Server: {items(r.files.count, 'Datei', 'Dateien')}, {size(r.files.bytes)}. In den Sicherungen: {items(r.copies.count, 'Kopie', 'Kopien')}, {size(r.copies.bytes)}.
            {r.waiting > 0 && ` ${items(r.waiting, 'Datei wird', 'Dateien werden')} gerade nicht genutzt, die Frist läuft noch.`}
          </p>
          <p className={any ? 'font-medium' : 'text-muted'}>
            {any ? `Löschbar: ${what}.` : 'Es gibt nichts zu löschen.'}
          </p>
          {done && <Note kind="ok">Gelöscht. Das steht im Protokoll.</Note>}
          {error && <Note kind="error">{error.message}</Note>}
          {any && <div><Button kind="danger" onClick={() => (setDone(false), setError(null), setAsk(true))}>Ungenutzte löschen</Button></div>}
          {ask && (
            <Confirm
              title="Ungenutzte Dateien löschen"
              text={`Gelöscht ${r.unused.files + r.spare.count === 1 ? 'wird' : 'werden'} ${what}. Das lässt sich nicht rückgängig machen. Was eine aufbewahrte Sicherung noch nennt, bleibt dort. Braucht ein PC eine Datei doch noch und hat sie selbst, lädt er sie wieder hoch.`}
              action="Endgültig löschen" danger run={clean} onClose={() => setAsk(false)}
            />
          )}
        </div>
      )}
    >
      <Field label="Löschbar nach (Tage)" min={7} max={3650} {...f.number('unusedDays')} help="Zählt ab dem Tag, an dem keine Seite die Datei mehr nutzt. 7 bis 3650 Tage. Frühere Fassungen von Seiten bleiben 90 Tage. Ersetzte Fassungen einer Datei und Dateien von Notizbüchern, deren Teilen beendet ist, sind gleich löschbar." />
      {f.footer}
    </Section>
  )
}

function Logs({ data, onSaved }) {
  const f = useSection('logs', data.logs, onSaved)
  // Der Server nennt die Zahl und löscht erst, wenn genau sie bestätigt ist
  const ask = f.error?.code === 'confirm_delete' && f.error
  return (
    <Section title="Protokolle" text="Legt fest, wie lange das Protokoll der Verwaltung und die Liste der Fehler gespeichert bleiben." onSubmit={f.submit}>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Protokoll aufbewahren (Tage)" min={0} max={3650} {...f.number('auditDays')} help="0 heißt unbegrenzt, sonst 30 bis 3650. Ältere Einträge werden endgültig gelöscht. Vorher siehst du, wie viele es sind. Danach löscht der Server laufend, was zu alt wird." />
        <Field label="Fehler aufbewahren (Tage)" min={1} max={365} {...f.number('errorDays')} help="Zählt ab dem letzten Auftreten. Ältere Fehler werden ohne Rückfrage gelöscht." />
      </div>
      <div className="grid gap-1.5">
        <label className="flex min-h-9 items-center gap-3 font-medium">
          <input type="checkbox" aria-describedby="app-fehler" checked={f.v.appErrors} onChange={(e) => f.set('appErrors', e.target.checked)} className="size-4 accent-[var(--accent)]" />
          Technische Fehler aus den Apps sammeln
        </label>
        <p id="app-fehler" className="max-w-[65ch] text-muted">
          Gilt für alle angemeldeten Apps ab 0.64.0. Sie senden Fehlerart, Programmstelle und Version, aber keine Inhalte, Namen oder Dateien. Person und Gerät speichert der Server dazu nicht. In der App steht, ob das an ist. Frag bei Bedarf euren Datenschutz oder Betriebsrat.
        </p>
      </div>
      {ask ? <div><Button type="submit" kind="primary">Speichern</Button></div> : f.footer}
      {ask && (
        <Confirm
          title="Alte Einträge löschen" text={`Beim Speichern ${ask.count === 1 ? 'wird ein Eintrag' : `werden ${ask.count} Einträge`} im Protokoll endgültig gelöscht. Das lässt sich nicht rückgängig machen. Exportiere sie vorher als CSV, wenn du sie noch brauchst.`}
          action="Speichern und löschen" danger run={() => f.store({ confirmed: ask.count })} onClose={f.clearError}
        />
      )}
    </Section>
  )
}
