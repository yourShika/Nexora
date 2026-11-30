// Wer darf was: Konten, Rollen und Einladungen. Alle Regeln liegen hier, die Oberfläche zeigt sie nur an
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { audit, tx } from './db.js'
import { HttpError } from './errors.js'
import { EMAIL, read } from './settings.js'

const ROLES = { admin: 'Administrator', member: 'Mitglied' }
const now = () => new Date().toISOString()
const hash = (token) => createHash('sha256').update(token).digest('hex')
const sameMail = (a, b) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase()

const getUser = (db, id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id)
const activeAdmins = (db) => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'").get().n

// who: geprüfte Angaben aus dem Token. Legt das Konto an oder bringt es auf den neuen Stand
function putUser(db, who, role, status) {
  db.prepare(`INSERT INTO users (id, name, email, groups, first_seen, last_seen, role, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, email = excluded.email, groups = excluded.groups, last_seen = excluded.last_seen,
      role = excluded.role, status = excluded.status`)
    .run(who.id, who.name, who.email, JSON.stringify(who.groups), now(), now(), role, status)
  return { id: who.id, name: who.name, email: who.email, groups: who.groups, role, status }
}

// Angemeldete Person → Konto mit Zugang, sonst ein Fehler mit code für die passende Seite
export function enter(db, who, adminIds = []) {
  return tx(db, () => {
    const u = getUser(db, who.id)
    // Nur solange es keinen aktiven Admin gibt. Danach zählt allein, was in der Oberfläche steht
    if (adminIds.includes(who.id.toLowerCase()) && !activeAdmins(db)) {
      audit(db, null, 'user.bootstrap', who.name, 'Erster Administrator aus NEXORA_ADMIN_IDS')
      return putUser(db, who, 'admin', 'active')
    }
    if (u?.status === 'blocked') throw new HttpError(403, 'Dein Zugang ist gesperrt. Wende dich an die Verwaltung von Nexora.', { code: 'blocked' })
    if (u?.status === 'active') return putUser(db, who, u.role, 'active')
    // Mit der eingeladenen Adresse angemeldet: gilt ohne Link, damit die Desktop-App reicht. Die Adresse stammt aus dem
    // geprüften Token des eigenen Mandanten. Administratorrechte gibt es nur mit dem geheimen Link
    const invited = db.prepare("SELECT * FROM invitations WHERE status = 'open' AND expires_at >= ? ORDER BY created_at DESC").all(now()).filter((i) => sameMail(i.email, who.login))
    const member = invited.find((i) => i.role === 'member')
    if (member) return take(db, who, member)
    if (read(db, 'access').mode === 'entra') {
      audit(db, who, 'user.join', who.name, 'Zugang über Entra')
      return putUser(db, who, 'member', 'active')
    }
    if (u) throw new HttpError(403, 'Deine Einladung wartet auf die Bestätigung der Verwaltung.', { code: 'pending' })
    if (invited.length) throw new HttpError(403, 'Du bist als Administrator eingeladen. Nimm die Einladung zuerst über den Link im Browser an.', { code: 'not_invited' })
    throw new HttpError(403, 'Für dieses Konto gibt es noch keinen Zugang. Du brauchst eine Einladung. Hast du sie an eine andere Adresse bekommen, nimm sie über den Link im Browser an.', { code: 'not_invited' })
  })
}

export const listUsers = (db) =>
  db.prepare("SELECT id, name, email, role, status, last_seen AS lastSeen FROM users WHERE status <> 'pending' ORDER BY name COLLATE NOCASE").all()

export function changeUser(db, actor, id, patch) {
  return tx(db, () => {
    const u = getUser(db, id)
    if (!u) throw new HttpError(404, 'Diese Person gibt es nicht mehr')
    if (u.status === 'pending') throw new HttpError(409, 'Bestätige zuerst die Einladung dieser Person.')
    const role = patch.role ?? u.role
    const status = patch.status ?? u.status
    if (!Object.hasOwn(ROLES, role) || !['active', 'blocked'].includes(status)) throw new HttpError(400, 'Ungültige Rolle oder ungültiger Status')
    const losesAdmin = u.role === 'admin' && u.status === 'active' && (role !== 'admin' || status !== 'active')
    if (losesAdmin && activeAdmins(db) === 1) throw new HttpError(409, 'Das ist der letzte aktive Administrator. Mach zuerst eine andere Person zum Administrator.')
    db.prepare('UPDATE users SET role = ?, status = ? WHERE id = ?').run(role, status, id)
    if (role !== u.role) audit(db, actor, 'user.role', u.name, `${ROLES[u.role]} → ${ROLES[role]}`)
    if (status !== u.status) audit(db, actor, 'user.status', u.name, status === 'blocked' ? 'Gesperrt' : 'Entsperrt')
  })
}

const INVITES = `SELECT i.id, i.email, i.role, i.status, i.expires_at AS expiresAt, i.sent_at AS sentAt, i.send_error AS sendError,
    b.name AS invitedBy, a.name AS accountName, a.email AS accountEmail
  FROM invitations i LEFT JOIN users b ON b.id = i.invited_by LEFT JOIN users a ON a.id = i.accepted_by`
const view = (i) => ({ ...i, status: i.status === 'open' && i.expiresAt < now() ? 'expired' : i.status })

export const listInvitations = (db) => db.prepare(`${INVITES} WHERE i.status IN ('open', 'pending') ORDER BY i.created_at DESC`).all().map(view)

export function getInvitation(db, id) {
  const i = db.prepare(`${INVITES} WHERE i.id = ?`).get(id)
  if (!i) throw new HttpError(404, 'Diese Einladung gibt es nicht mehr')
  return view(i)
}

const newLink = (db) => ({
  token: randomBytes(32).toString('base64url'),
  expires: new Date(Date.now() + read(db, 'access').inviteDays * 864e5).toISOString(),
})

// Gibt das Einmal-Token genau einmal zurück; gespeichert ist nur sein Hash
export function createInvitation(db, actor, { email, role }) {
  const mail = typeof email === 'string' ? email.trim() : ''
  const fields = {}
  if (!EMAIL.test(mail) || mail.length > 254) fields.email = 'Bitte eine gültige E-Mail-Adresse angeben.'
  if (!Object.hasOwn(ROLES, role ?? '')) fields.role = 'Bitte eine Rolle wählen.'
  if (Object.keys(fields).length) throw new HttpError(400, 'Bitte die markierten Felder prüfen.', { fields })
  return tx(db, () => {
    const taken = (message) => new HttpError(409, message, { fields: { email: message } })
    if (listUsers(db).some((u) => sameMail(u.email, mail))) throw taken('Diese Person hat schon ein Konto.')
    if (listInvitations(db).some((i) => sameMail(i.email, mail))) throw taken('Für diese Adresse gibt es schon eine Einladung. Sende sie in der Liste erneut.')
    const { token, expires } = newLink(db)
    const id = randomUUID()
    db.prepare('INSERT INTO invitations (id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, mail, role, hash(token), actor.id, now(), expires)
    audit(db, actor, 'invite.create', mail, `Rolle ${ROLES[role]}`)
    return { id, token }
  })
}

// Neuer Link, der alte gilt nicht mehr
export function renewInvitation(db, actor, id) {
  return tx(db, () => {
    const i = getInvitation(db, id)
    if (!['open', 'expired'].includes(i.status)) throw new HttpError(409, 'Diese Einladung lässt sich nicht mehr senden.')
    const { token, expires } = newLink(db)
    db.prepare('UPDATE invitations SET token_hash = ?, expires_at = ?, sent_at = NULL, send_error = NULL WHERE id = ?').run(hash(token), expires, id)
    audit(db, actor, 'invite.resend', i.email, 'Neuer Link, der alte gilt nicht mehr')
    return { id, token }
  })
}

export function noteSent(db, id, error = null) {
  db.prepare('UPDATE invitations SET sent_at = ?, send_error = ? WHERE id = ?').run(error ? null : now(), error, id)
}

export function revokeInvitation(db, actor, id) {
  tx(db, () => {
    const i = db.prepare("SELECT * FROM invitations WHERE id = ? AND status IN ('open', 'pending')").get(id)
    if (!i) throw new HttpError(404, 'Diese Einladung gibt es nicht mehr')
    db.prepare("UPDATE invitations SET status = 'revoked' WHERE id = ?").run(id)
    if (i.accepted_by) db.prepare("DELETE FROM users WHERE id = ? AND status = 'pending'").run(i.accepted_by)
    audit(db, actor, 'invite.revoke', i.email, i.status === 'pending' ? 'Abgelehnt' : 'Zurückgezogen')
  })
}

function openByToken(db, token) {
  const i = typeof token === 'string' ? db.prepare("SELECT * FROM invitations WHERE token_hash = ? AND status = 'open'").get(hash(token)) : null
  if (!i || i.expires_at < now()) throw new HttpError(410, 'Diese Einladung ist abgelaufen, zurückgezogen oder schon benutzt. Bitte um eine neue.', { code: 'invite_gone' })
  return i
}

// Vor der Anmeldung: nur wer einlädt, bis wann und mit welcher Rolle, keine Adressen
export function previewInvitation(db, token) {
  const i = openByToken(db, token)
  return { invitedBy: getUser(db, i.invited_by)?.name ?? 'Die Verwaltung', expiresAt: i.expires_at, role: i.role }
}

// Eingeladene Adresse und Konto passen zusammen
function take(db, who, i) {
  // Eine ältere Einladung, die für dasselbe Konto noch auf Bestätigung wartet, ist damit erledigt
  db.prepare("UPDATE invitations SET status = 'revoked' WHERE accepted_by = ? AND status = 'pending'").run(who.id)
  db.prepare("UPDATE invitations SET status = 'accepted', accepted_by = ? WHERE id = ?").run(who.id, i.id)
  audit(db, who, 'invite.accept', i.email, `Rolle ${ROLES[i.role]}`)
  return putUser(db, who, i.role, 'active')
}

export function acceptInvitation(db, who, token) {
  return tx(db, () => {
    const i = openByToken(db, token)
    const u = getUser(db, who.id)
    if (u?.status === 'blocked') throw new HttpError(403, 'Dein Zugang ist gesperrt. Eine Einladung hebt das nicht auf.', { code: 'blocked' })
    const match = sameMail(i.email, who.login)
    // Wer schon Zugang hat, verbraucht keine fremde Einladung und ändert damit auch nicht seine Rolle
    if (u?.status === 'active') {
      if (match) db.prepare("UPDATE invitations SET status = 'accepted', accepted_by = ? WHERE id = ?").run(who.id, i.id)
      return putUser(db, who, u.role, 'active')
    }
    if (match) return take(db, who, i)
    db.prepare("UPDATE invitations SET status = 'revoked' WHERE accepted_by = ? AND status = 'pending'").run(who.id)
    db.prepare("UPDATE invitations SET status = 'pending', accepted_by = ? WHERE id = ?").run(who.id, i.id)
    // Anderes Konto als eingeladen (Alias, Gast oder weitergeleiteter Link): ein Admin entscheidet
    audit(db, who, 'invite.pending', i.email, `Angemeldet als ${who.login ?? 'unbekannt'}, wartet auf Bestätigung`)
    return putUser(db, who, 'member', 'pending')
  })
}

export function confirmInvitation(db, actor, id) {
  tx(db, () => {
    const i = db.prepare("SELECT * FROM invitations WHERE id = ? AND status = 'pending'").get(id)
    const u = i && getUser(db, i.accepted_by)
    if (!u) throw new HttpError(404, 'Hier gibt es nichts mehr zu bestätigen')
    db.prepare("UPDATE invitations SET status = 'accepted' WHERE id = ?").run(id)
    const waiting = u.status === 'pending'
    if (waiting) db.prepare("UPDATE users SET status = 'active', role = ? WHERE id = ?").run(i.role, u.id)
    audit(db, actor, 'invite.confirm', u.name, `Einladung an ${i.email}, ${waiting ? `Rolle ${ROLES[i.role]}` : 'Konto hatte schon einen Status, Rolle unverändert'}`)
  })
}
