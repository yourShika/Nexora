// Einstellungen, die Admins in der Oberfläche ändern. Einziger Ort für Standardwerte und Prüfung;
// Zugang, Mailversand und Sicherung lesen immer den gespeicherten Stand.
import { decrypt, encrypt } from './crypt.js'
import { getSetting, setSetting } from './db.js'
import { HttpError } from './errors.js'

export const DEFAULTS = {
  access: { mode: 'invited', inviteDays: 7 }, // mode: 'invited' | 'entra'
  smtp: { host: '', port: 587, security: 'starttls', user: '', from: '' }, // security: 'starttls' | 'tls' | 'none'
  backup: { enabled: true, time: '02:00', keep: 14 },
  logs: { auditDays: 0, errorDays: 30, appErrors: false }, // auditDays 0: unbegrenzt
  files: { unusedDays: 90 }, // ab dann lassen sich ungenutzte Bilder und Anhänge löschen, nur von Hand
}
const SMTP_PASSWORD = 'smtp.password'

export const EMAIL = /^[^\s@<>",;:\\]+@[^\s@<>",;:\\]+\.[^\s@<>",;:\\]+$/
export const read = (db, section) => ({ ...DEFAULTS[section], ...getSetting(db, section, {}) })

const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max
const text = (v) => (typeof v === 'string' ? v.trim() : '')

const CHECK = {
  access(v) {
    const fields = {}
    if (!['invited', 'entra'].includes(v.mode)) fields.mode = 'Bitte eine der beiden Möglichkeiten wählen.'
    if (!whole(v.inviteDays, 1, 60)) fields.inviteDays = 'Bitte 1 bis 60 Tage angeben.'
    return [{ mode: v.mode, inviteDays: v.inviteDays }, fields]
  },
  smtp(v) {
    const out = { host: text(v.host), port: v.port, security: v.security, user: text(v.user), from: text(v.from) }
    const fields = {}
    if (!['starttls', 'tls', 'none'].includes(out.security)) fields.security = 'Bitte eine Verschlüsselung wählen.'
    if (!whole(out.port, 1, 65535)) fields.port = 'Bitte einen Port von 1 bis 65535 angeben.'
    if (out.host && !/^[a-z0-9.:_-]{1,253}$/i.test(out.host)) fields.host = 'Bitte nur den Servernamen angeben, ohne https:// und ohne Leerzeichen.'
    // Ein leerer Server schaltet den Versand ab, dann ist auch kein Absender nötig
    if ((out.host || out.from) && !EMAIL.test(out.from)) fields.from = 'Bitte eine gültige Absender-Adresse angeben.'
    if (out.user && out.security === 'none') fields.security = 'Mit Benutzername ist eine Verschlüsselung nötig, sonst geht das Passwort im Klartext übers Netz.'
    return [out, fields]
  },
  backup(v) {
    const fields = {}
    if (typeof v.enabled !== 'boolean') fields.enabled = 'Bitte an oder aus wählen.'
    if (typeof v.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v.time)) fields.time = 'Bitte eine Uhrzeit wie 02:00 angeben.'
    if (!whole(v.keep, 1, 365)) fields.keep = 'Bitte 1 bis 365 Sicherungen angeben.'
    return [{ enabled: v.enabled, time: v.time, keep: v.keep }, fields]
  },
  logs(v) {
    const fields = {}
    if (v.auditDays !== 0 && !whole(v.auditDays, 30, 3650)) fields.auditDays = 'Bitte 0 für unbegrenzt oder 30 bis 3650 Tage angeben.'
    if (!whole(v.errorDays, 1, 365)) fields.errorDays = 'Bitte 1 bis 365 Tage angeben.'
    if (typeof v.appErrors !== 'boolean') fields.appErrors = 'Bitte an oder aus wählen.'
    return [{ auditDays: v.auditDays, errorDays: v.errorDays, appErrors: v.appErrors }, fields]
  },
  files(v) {
    return [{ unusedDays: v.unusedDays }, whole(v.unusedDays, 7, 3650) ? {} : { unusedDays: 'Bitte 7 bis 3650 Tage angeben.' }]
  },
}

const LABELS = {
  mode: 'Zugang', inviteDays: 'Gültigkeit der Einladung', host: 'Server', port: 'Port', security: 'Verschlüsselung', user: 'Benutzername',
  from: 'Absender', enabled: 'Automatische Sicherung', time: 'Uhrzeit', keep: 'Aufbewahrung',
  auditDays: 'Aufbewahrung des Protokolls', unusedDays: 'Frist für ungenutzte Dateien', errorDays: 'Aufbewahrung der Fehler', appErrors: 'Fehler aus den Apps sammeln',
}

// Speichert einen Abschnitt; gibt zurück, was sich geändert hat (für das Protokoll, ohne Geheimnisse)
export function save(db, section, input, secretKey) {
  if (!Object.hasOwn(CHECK, section)) throw new HttpError(404, 'Diese Einstellung gibt es nicht')
  const before = read(db, section)
  const [value, fields] = CHECK[section](input)
  const changed = Object.keys(value).filter((k) => value[k] !== before[k]).map((k) => LABELS[k])
  const smtp = section === 'smtp'
  const password = smtp && typeof input.password === 'string' ? input.password : ''
  if (smtp) {
    const stored = getSetting(db, SMTP_PASSWORD) != null
    // Sonst ließe sich das gespeicherte Passwort an einen fremden Mailserver schicken
    const moved = ['host', 'port', 'security', 'user'].some((k) => value[k] !== before[k])
    if (value.user && !password && (!stored || moved)) fields.password = stored ? 'Server oder Anmeldung geändert: bitte das Passwort neu eingeben.' : 'Bitte das Passwort eingeben.'
    if (password && !value.user) fields.user = 'Zum Passwort gehört ein Benutzername.'
    if (password && !secretKey) fields.password = 'NEXORA_SECRET_KEY fehlt in der .env, darum lässt sich das Passwort nicht sicher speichern.'
  }
  if (Object.keys(fields).length) throw new HttpError(400, 'Bitte die markierten Felder prüfen.', { fields })
  setSetting(db, section, value)
  if (password) {
    setSetting(db, SMTP_PASSWORD, encrypt(secretKey, SMTP_PASSWORD, password))
    changed.push('Passwort')
  } else if (smtp && !value.user) db.prepare('DELETE FROM settings WHERE key = ?').run(SMTP_PASSWORD)
  return changed
}

// Für die Oberfläche: nie das Passwort, nur ob eines gespeichert ist
export const publicSmtp = (db) => ({ ...read(db, 'smtp'), hasPassword: getSetting(db, SMTP_PASSWORD) != null })

// Für den Versand; null, wenn kein Mailserver eingetragen ist
export function smtpForSending(db, secretKey) {
  const smtp = read(db, 'smtp')
  if (!smtp.host) return null
  if (!smtp.user) return smtp
  try {
    return { ...smtp, password: decrypt(secretKey, SMTP_PASSWORD, getSetting(db, SMTP_PASSWORD)) }
  } catch {
    throw new Error('Das gespeicherte SMTP-Passwort lässt sich nicht lesen. Wurde NEXORA_SECRET_KEY geändert? Dann das Passwort neu eingeben.')
  }
}
