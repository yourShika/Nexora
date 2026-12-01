// Mailversand über den eingetragenen SMTP-Server
import nodemailer from 'nodemailer'

const REASONS = {
  EAUTH: 'Der Mailserver hat Benutzername oder Passwort abgelehnt.',
  EDNS: 'Der Name des Mailservers wurde nicht gefunden.',
  ETIMEDOUT: 'Der Mailserver antwortet nicht. Server, Port und Firewall prüfen.',
  ECONNECTION: 'Keine Verbindung zum Mailserver. Server, Port und Firewall prüfen.',
  ESOCKET: 'Keine Verbindung zum Mailserver. Server, Port, Verschlüsselung und Zertifikat prüfen.',
  ETLS: 'Die verschlüsselte Verbindung zum Mailserver ist fehlgeschlagen. Verschlüsselung und Zertifikat prüfen.',
  EENVELOPE: 'Der Mailserver hat Absender oder Empfänger abgelehnt.',
}

export async function sendMail(smtp, { to, subject, text, html }) {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.security === 'tls',
    requireTLS: smtp.security === 'starttls', // nie still auf Klartext zurückfallen
    ignoreTLS: smtp.security === 'none',
    auth: smtp.user ? { user: smtp.user, pass: smtp.password } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
  try {
    await transport.sendMail({ from: { name: 'Nexora', address: smtp.from }, to: { name: '', address: to }, subject, text, html })
  } catch (e) {
    console.error('Mailversand fehlgeschlagen:', e.code, e.message)
    throw new Error(REASONS[e.code] ?? 'Die Mail wurde nicht verschickt. Details stehen in der Ausgabe des Containers.', { cause: e })
  } finally {
    transport.close()
  }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

// Mitglieder brauchen nur die Desktop-App, Administratoren nehmen die Einladung im Browser an.
// Der Link führt immer auf die Seite der Einladung, nie direkt zur .exe: solche Links halten Mailfilter oft auf
export function invitationMail({ to, inviter, link, expires, role }) {
  const until = new Date(expires).toLocaleDateString('de-DE', { dateStyle: 'long' })
  const app = role !== 'admin'
  const action = app ? 'Nexora herunterladen' : 'Einladung annehmen'
  const lines = [
    `${inviter} hat dich zu Nexora eingeladen.`,
    app ? 'Lade Nexora über den Link herunter und installiere es. Melde dich beim ersten Start mit deinem Microsoft-Konto an. Der Team-Server ist meist schon eingetragen.' : 'Nimm die Einladung im Browser mit deinem Microsoft-Konto an. Danach kannst du dort auch Nexora herunterladen.',
    `Die Einladung gilt einmal und bis zum ${until}.`,
  ]
  return {
    to,
    subject: 'Einladung zu Nexora',
    text: `Hallo,\n\n${lines.join('\n')}\n\n${action}:\n${link}\n\nDu erwartest keine Einladung? Dann kannst du diese Mail ignorieren.\n`,
    html: `<div style="font-family:system-ui,'Segoe UI',sans-serif;font-size:15px;line-height:1.6;color:#16191a"><p>Hallo,</p><p>${lines.map(esc).join('<br>')}</p><p><a href="${esc(link)}" style="display:inline-block;padding:10px 16px;border-radius:6px;background:#0e6f78;color:#fafbfb;text-decoration:none">${action}</a></p><p style="font-size:13px;color:#586064">Falls der Knopf nicht geht: ${esc(link)}</p><p style="font-size:13px;color:#586064">Du erwartest keine Einladung? Dann kannst du diese Mail ignorieren.</p></div>`,
  }
}
