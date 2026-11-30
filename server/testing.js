// Hilfen für die Server-Tests: eigene Schlüssel statt Entra, Testserver, kleiner SMTP-Empfänger (nicht im Image)
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, openDb } from './app.js'

export const TENANT = '11111111-2222-3333-4444-555555555555'
export const CLIENT = '99999999-8888-7777-6666-555555555555'
export const AUTHORITY = `https://login.microsoftonline.com/${TENANT}`
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
export const keyFor = async (kid) => (kid === 'k1' ? publicKey : undefined)

export function token(claims = {}, { key = privateKey, kid = 'k1' } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const body = { iss: `${AUTHORITY}/v2.0`, tid: TENANT, aud: CLIENT, exp: now + 3600, nbf: now - 10, scp: 'access_as_user', oid: 'u-1', name: 'Test Person', preferred_username: 'test@example.test', groups: ['IT'], ...claims }
  const data = `${enc({ alg: 'RS256', kid })}.${enc(body)}`
  return `${data}.${createSign('RSA-SHA256').update(data).sign(key).toString('base64url')}`
}

export const person = (id, name = id) => token({ oid: id, name, preferred_username: `${id}@example.test` })

// Erst am Ende löschen: t.after läuft in der Reihenfolge der Anmeldung, die Datenbank wäre sonst noch offen
const dirs = []
process.on('exit', () => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
export function tempDir() {
  dirs.push(mkdtempSync(join(tmpdir(), 'nexora-server-')))
  return dirs.at(-1)
}

// Läuft auf einem freien Port; call(Methode, Pfad, Token, Daten) → [Status, Antwort]
export async function startServer(t, cfg = {}) {
  const dataDir = cfg.dataDir ?? tempDir()
  const db = openDb(dataDir)
  const server = createServer({
    tenant: TENANT, clientId: CLIENT, authority: AUTHORITY, version: '0.0.0-test', keyFor, db, dataDir,
    publicUrl: 'https://nexora.example.test', adminIds: ['chef'], secretKey: 'test-schluessel-mit-mindestens-32-zeichen', ...cfg,
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  let open = true
  const close = async () => {
    if (!open) return
    open = false
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
    db.close()
  }
  t.after(close)
  const base = `http://127.0.0.1:${server.address().port}`
  const call = (method, path, bearer, body) =>
    fetch(base + path, {
      method,
      headers: { ...(bearer && { authorization: `Bearer ${bearer}` }), ...(method !== 'GET' && { 'content-type': 'application/json' }) },
      body: ['GET', 'DELETE'].includes(method) ? undefined : JSON.stringify(body ?? {}),
    }).then(async (r) => [r.status, await r.json()])
  return { base, call, db, dataDir, close }
}

// Nimmt Mails ohne Verschlüsselung und Anmeldung an und merkt sie sich
export async function startSmtp(t) {
  const mails = []
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    let data = null
    let rest = ''
    const say = (line) => socket.write(`${line}\r\n`)
    socket.on('error', () => {})
    say('220 test')
    socket.on('data', (chunk) => {
      rest += chunk.toString('utf8')
      for (let i; (i = rest.indexOf('\r\n')) >= 0; ) {
        const line = rest.slice(0, i)
        rest = rest.slice(i + 2)
        if (data) {
          if (line === '.') (mails.push(data.join('\n')), (data = null), say('250 ok'))
          else data.push(line)
        } else if (/^DATA/i.test(line)) ((data = []), say('354 weiter'))
        else if (/^RCPT TO:<abgelehnt/i.test(line)) say('550 nein')
        else if (/^STARTTLS/i.test(line)) say('502 gibt es nicht')
        else if (/^QUIT/i.test(line)) (say('221 ende'), socket.end())
        else say('250 ok')
      }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => (server.close(), sockets.forEach((s) => s.destroy())))
  return { port: server.address().port, mails }
}
