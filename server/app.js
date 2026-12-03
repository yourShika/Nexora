// Nexora-Server: API für Desktop-App und Weboberfläche. Die Regeln stehen in access.js und settings.js
import http from 'node:http'
import {
  acceptInvitation, changeUser, confirmInvitation, createInvitation, enter, getInvitation, listInvitations, listUsers,
  noteSent, previewInvitation, renewInvitation, revokeInvitation,
} from './access.js'
import { keyStore, verifyToken } from './auth.js'
import { listBackups, listRestorable, requestRestore, runBackup } from './backup.js'
import { audit, getSetting, setSetting, tx } from './db.js'
import { allDevices, checkDevice, deviceOf, endDevice, listDevices, touchDevice } from './devices.js'
import { appDownload } from './download.js'
import { HttpError } from './errors.js'
import { receive, sendFile } from './files.js'
import { auditFilter, cleanLogs, clearErrors, errorState, exportAudit, listErrors, noteError, oldAudit, SINCE, takeErrors } from './logs.js'
import { invitationMail, sendMail } from './mail.js'
import {
  adminNotebooks, checkPath, createNotebook, endNotebook, fileInfo, getShares, holdPage, live, members, people, pull, push, putFile, seen, setOwner, setShare, status,
  version, versions, watchStatus, writers,
} from './notebooks.js'
import { overview } from './overview.js'
import { EMAIL, publicSmtp, read, save, smtpForSending } from './settings.js'
import { staticFiles } from './static.js'
import { cleanFiles, fileReport } from './storage.js'

export { openDb } from './db.js'

const MAX_BODY = 64 * 1024
const MAX_PUSH = 32 * 1024 * 1024
const AUDIT_PAGE = 50

async function readJson(req, max) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Erwartet JSON')
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    if (size > max) throw new HttpError(413, 'Die Anfrage ist zu groß')
    parts.push(part)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new HttpError(400, 'Das JSON ist ungültig')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Erwartet ein JSON-Objekt')
  return body
}

// cfg: tenant, clientId, authority, version, db, dataDir, publicUrl, adminIds, secretKey, publicDir, downloadDir, keyFor (Tests)
export function createServer(cfg) {
  const { db } = cfg
  const keyFor = cfg.keyFor ?? keyStore(`${cfg.authority}/discovery/v2.0/keys`)
  const app = appDownload(cfg.downloadDir ?? '', cfg.publicUrl)
  const web = cfg.publicDir ? staticFiles(cfg.publicDir, cfg.authority) : () => false

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      // Anmeldung nur über Bearer-Token, keine Cookies: jede Herkunft darf fragen
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    })
    res.end(body === undefined ? undefined : JSON.stringify(body))
  }

  // Nur die Anmeldung, noch ohne Zugang (zum Annehmen einer Einladung)
  async function identity(req) {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1]
    try {
      return await verifyToken(token, { keyFor, tenant: cfg.tenant, clientId: cfg.clientId })
    } catch (e) {
      throw new HttpError(401, `Nicht angemeldet: ${e.message}`, { code: 'signed_out' })
    }
  }
  async function user(req) {
    const who = await identity(req)
    const device = deviceOf(req.headers)
    checkDevice(db, who.id, device)
    const me = enter(db, who, cfg.adminIds)
    touchDevice(db, me, device)
    return me
  }
  async function admin(req) {
    const u = await user(req)
    if (u.role !== 'admin') throw new HttpError(403, 'Das dürfen nur Administratoren.', { code: 'not_admin' })
    return u
  }

  // Der Link kommt nie aus der Anfrage (Host-Kopf), sonst ließe er sich auf fremde Server umbiegen.
  // Das Token steht hinter # und taucht so in keinem Server- oder Proxy-Protokoll auf
  const needUrl = () => {
    if (!cfg.publicUrl) throw new HttpError(409, 'NEXORA_PUBLIC_URL fehlt in der .env. Ohne die Adresse des Servers gibt es keinen Einladungslink.')
  }
  async function deliver(actor, { id, token }) {
    const link = `${cfg.publicUrl}/einladung#${token}`
    let mailed = false
    let mailError = null
    try {
      const smtp = smtpForSending(db, cfg.secretKey)
      if (smtp) {
        const i = getInvitation(db, id)
        await sendMail(smtp, invitationMail({ to: i.email, inviter: actor.name, link, expires: i.expiresAt, role: i.role }))
        noteSent(db, id)
        mailed = true
      }
    } catch (e) {
      mailError = e.message
      noteError(db, 'mail', e.cause ?? e, cfg.version)
      noteSent(db, id, e.message)
    }
    return { invitation: getInvitation(db, id), link, mailed, mailError }
  }

  const settings = () => ({
    access: read(db, 'access'),
    smtp: publicSmtp(db),
    backup: read(db, 'backup'),
    logs: read(db, 'logs'),
    files: read(db, 'files'),
    fileReport: fileReport(db, cfg.dataDir),
    backupLast: getSetting(db, 'backup.last'),
    backupCount: listBackups(cfg.dataDir).length,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    publicUrl: cfg.publicUrl ?? null,
    hasSecretKey: !!cfg.secretKey,
  })

  function auditPage(query) {
    const { where, args } = auditFilter(query)
    const before = Number(query.get('before'))
    if (Number.isSafeInteger(before) && before > 0) (where.push('id < ?'), args.push(before))
    const rows = db.prepare(`SELECT id, at, actor, action, target, detail FROM audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, AUDIT_PAGE + 1)
    return { entries: rows.slice(0, AUDIT_PAGE), more: rows.length > AUDIT_PAGE }
  }

  // Dateien laufen als Strom, nicht als JSON. Recht und Pfad zuerst, erst dann werden Daten angenommen
  async function upload({ me, id, query, req }) {
    const path = checkPath(query.get('path'))
    fileInfo(db, me, id, path, 'edit')
    return putFile(db, me, id, path, { ...(await receive(cfg.dataDir, req, cfg.maxFile)), base: query.get('base') })
  }
  async function download({ me, id, query, res }) {
    const file = fileInfo(db, me, id, query.get('path'))
    // Leerer Prüfwert: auf dem Server aufgeräumt, bis ein PC sie wieder hochlädt
    if (!file?.hash) throw new HttpError(404, 'Diese Datei gibt es in dem Notizbuch nicht.', { code: 'file_missing' })
    await sendFile(cfg.dataDir, res, file)
  }

  // [Methode, Pfad, wer, Ablauf({ me, id, body, query }), Besonderes]; "wer" läuft vor allem anderen.
  // check() prüft Anmeldung und Konto noch einmal, für Anfragen, die offen bleiben
  // raw: der Ablauf liest oder schreibt den Datenstrom selbst; max: größere JSON-Anfrage erlaubt
  const ID = '([\\w-]{1,100})'
  const routes = [
    ['GET', '/health', null, () => (db.prepare('SELECT 1').get(), { ok: true, version: cfg.version })],
    // Was die Desktop-App und der Browser für die Anmeldung brauchen; so steht dort kein Mandant fest
    ['GET', '/api/config', null, () => ({ tenant: cfg.tenant, clientId: cfg.clientId, authority: cfg.authority, scope: `api://${cfg.clientId}/access_as_user` })],
    // Desktop-App, ohne Anmeldung: derselbe Installer liegt auch öffentlich auf GitHub
    ['GET', '/api/app', null, () => app.info()],
    ['GET', '/api/app/download', null, ({ res }) => app.send(res), { raw: true }],
    ['GET', '/api/me', user, ({ me }) => me],
    ['POST', '/api/invitations/preview', null, ({ body }) => previewInvitation(db, body.token)],
    ['POST', '/api/invitations/accept', identity, ({ me, body }) => acceptInvitation(db, me, body.token)],
    ['GET', '/api/devices', user, ({ me, req }) => ({ devices: listDevices(db, me.id, deviceOf(req.headers)?.id) })],
    ['DELETE', `/api/devices/${ID}`, user, ({ me, id }) => endDevice(db, me, me.id, id)],
    // Die App fragt immer erst, ob sie senden darf
    ['GET', '/api/errors', user, () => errorState(db)],
    ['POST', '/api/errors', user, ({ body }) => takeErrors(db, body.errors)],
    ['GET', '/api/people', user, ({ me }) => people(db, me)],
    ['GET', '/api/notebooks', user, ({ me }) => status(db, me)],
    ['POST', '/api/notebooks/status', user, ({ me, body, ...open }) => watchStatus(db, me, body, open)],
    ['POST', '/api/notebooks/seen', user, ({ me, body }) => seen(db, me, body)],
    ['GET', `/api/notebooks/${ID}/members`, user, ({ me, id }) => members(db, me, id)],
    ['POST', '/api/notebooks', user, ({ me, body }) => createNotebook(db, me, body)],
    ['DELETE', `/api/notebooks/${ID}`, user, ({ me, id }) => endNotebook(db, me, id)],
    ['GET', `/api/notebooks/${ID}/shares`, user, ({ me, id }) => getShares(db, me, id)],
    ['PUT', `/api/notebooks/${ID}/shares`, user, ({ me, id, body }) => setShare(db, me, id, body)],
    ['PUT', `/api/notebooks/${ID}/owner`, user, ({ me, id, body }) => setOwner(db, me, id, body.user)],
    ['GET', `/api/notebooks/${ID}/changes`, user, ({ me, id, query }) => pull(db, me, id, query.get('since') ?? '0')],
    ['POST', `/api/notebooks/${ID}/changes`, user, ({ me, id, body }) => push(db, me, id, body), { max: MAX_PUSH }],
    ['POST', `/api/notebooks/${ID}/editing`, user, ({ me, id, body }) => holdPage(db, me, id, body)],
    ['POST', `/api/notebooks/${ID}/live`, user, ({ me, id, body, ...open }) => live(db, me, id, body, open), { max: MAX_PUSH }],
    ['GET', `/api/notebooks/${ID}/writers`, user, ({ me, id, query }) => writers(db, me, id, query.get('node'))],
    ['GET', `/api/notebooks/${ID}/versions`, user, ({ me, id, query }) => versions(db, me, id, query.get('node'))],
    ['GET', `/api/notebooks/${ID}/version`, user, ({ me, id, query }) => version(db, me, id, query.get('id'))],
    ['PUT', `/api/notebooks/${ID}/files`, user, upload, { raw: true }],
    ['GET', `/api/notebooks/${ID}/files`, user, download, { raw: true }],
    ['GET', '/api/admin/notebooks', admin, () => ({ notebooks: adminNotebooks(db) })],
    ['PUT', `/api/admin/notebooks/${ID}/owner`, admin, ({ me, id, body }) => setOwner(db, me, id, body.user, { asAdmin: true })],
    ['GET', '/api/admin/users', admin, () => ({ users: listUsers(db), invitations: listInvitations(db), devices: allDevices(db) })],
    ['DELETE', `/api/admin/users/${ID}/devices/${ID}`, admin, ({ me, id, id2 }) => endDevice(db, me, id, id2)],
    ['GET', '/api/admin/overview', admin, () => overview(db, cfg)],
    ['PATCH', `/api/admin/users/${ID}`, admin, ({ me, id, body }) => changeUser(db, me, id, body)],
    ['POST', '/api/admin/invitations', admin, ({ me, body }) => (needUrl(), deliver(me, createInvitation(db, me, body)))],
    ['POST', `/api/admin/invitations/${ID}/resend`, admin, ({ me, id }) => (needUrl(), deliver(me, renewInvitation(db, me, id)))],
    ['POST', `/api/admin/invitations/${ID}/confirm`, admin, ({ me, id }) => confirmInvitation(db, me, id)],
    ['DELETE', `/api/admin/invitations/${ID}`, admin, ({ me, id }) => revokeInvitation(db, me, id)],
    ['GET', '/api/admin/settings', admin, settings],
    ['PUT', `/api/admin/settings/${ID}`, admin, ({ me, id, body }) => {
      tx(db, () => {
        const sinceBefore = read(db, 'logs').appErrors
        const changed = save(db, id, body, cfg.secretKey)
        if (changed.length) audit(db, me, `settings.${id}`, { access: 'Zugang', smtp: 'E-Mail', backup: 'Sicherung', logs: 'Protokolle', files: 'Bilder und Anhänge' }[id], `Geändert: ${changed.join(', ')}`)
        if (id !== 'logs') return
        if (read(db, 'logs').appErrors && !sinceBefore) setSetting(db, SINCE, new Date().toISOString())
        // Löscht die neue Dauer Einträge, muss die Person genau diese Zahl gesehen haben. Sonst wird nichts gespeichert
        const count = oldAudit(db, read(db, 'logs').auditDays)
        if (count > (Number.isSafeInteger(body.confirmed) ? body.confirmed : 0)) throw new HttpError(409, `Damit werden ${count} Einträge im Protokoll endgültig gelöscht.`, { code: 'confirm_delete', count })
        cleanLogs(db, me)
      })
      return settings()
    }],
    ['POST', '/api/admin/mail-test', admin, async ({ me, body }) => {
      const to = typeof body.to === 'string' ? body.to.trim() : ''
      if (!EMAIL.test(to)) throw new HttpError(400, 'Bitte die markierten Felder prüfen.', { fields: { to: 'Bitte eine gültige E-Mail-Adresse angeben.' } })
      try {
        const smtp = smtpForSending(db, cfg.secretKey)
        if (!smtp) throw new Error('Es ist noch kein Mailserver gespeichert.')
        await sendMail(smtp, { to, subject: 'Testmail von Nexora', text: 'Der Mailversand des Nexora-Servers funktioniert.\n' })
      } catch (e) {
        throw new HttpError(502, e.message)
      }
      audit(db, me, 'settings.mailtest', to, 'Testmail verschickt')
    }],
    ['POST', '/api/admin/backup', admin, ({ me }) => {
      const last = runBackup(db, cfg.dataDir, { actor: me })
      if (!last.ok) throw new HttpError(500, `Die Sicherung ist fehlgeschlagen. ${last.error}`)
      return settings()
    }],
    ['GET', '/api/admin/backups', admin, () => ({ backups: listRestorable(cfg.dataDir), restored: getSetting(db, 'backup.restored') })],
    ['POST', '/api/admin/backups/restore', admin, ({ me, body }) => {
      if (typeof body?.file !== 'string') throw new HttpError(400, 'Keine Sicherung gewählt.')
      const done = requestRestore(db, cfg.dataDir, body.file, me)
      if (!done) throw new HttpError(404, 'Diese Sicherung gibt es nicht mehr.')
      // Erst antworten, dann beenden: Docker startet den Server neu, beim Start wird getauscht
      setTimeout(() => cfg.restart?.(), 300)
      return done
    }],
    ['POST', '/api/admin/files/clean', admin, ({ me, body }) => (cleanFiles(db, cfg.dataDir, me, body.confirmed), settings())],
    ['GET', '/api/admin/audit', admin, ({ query }) => auditPage(query)],
    ['POST', '/api/admin/audit/export', admin, ({ me, query }) => exportAudit(db, me, query)],
    ['GET', '/api/admin/errors', admin, () => ({ errors: listErrors(db) })],
    ['DELETE', '/api/admin/errors', admin, ({ me }) => clearErrors(db, me)],
  ].map(([method, path, guard, run, extra]) => ({ method, match: new RegExp(`^${path}$`), guard, run, ...extra }))

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x')
      const path = url.pathname
      if (req.method === 'OPTIONS') return send(res, 204)
      const here = routes.filter((r) => r.match.test(path))
      const route = here.find((r) => r.method === req.method)
      if (route) {
        const me = route.guard && (await route.guard(req))
        const body = !route.raw && ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req, route.max ?? MAX_BODY) : {}
        const [, id, id2] = route.match.exec(path)
        const result = await route.run({ me, id, id2, body, query: url.searchParams, req, res, check: () => route.guard(req) })
        return res.headersSent || res.destroyed ? undefined : send(res, 200, result ?? { ok: true })
      }
      if (here.length) return send(res, 405, { error: 'Das geht hier nicht' }, { allow: here.map((r) => r.method).join(', ') })
      if (!path.startsWith('/api/') && web(req, res, path)) return
      send(res, 404, { error: 'Gibt es nicht' })
    } catch (e) {
      if (res.headersSent) return res.destroy()
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...e.extra }, e.status === 413 ? { connection: 'close' } : {})
      console.error(req.method, req.url?.split('?')[0], e)
      noteError(db, 'api', e, cfg.version)
      send(res, 500, { error: 'Auf dem Server ist ein Fehler aufgetreten. Administratoren finden ihn unter „Fehler“ und in der Ausgabe des Containers.' })
    }
  })
}
