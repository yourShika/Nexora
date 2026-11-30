import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { verifyToken } from './auth.js'
import { CLIENT, keyFor, startServer, tempDir, TENANT, token } from './testing.js'

const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
const check = (t) => verifyToken(t, { keyFor, tenant: TENANT, clientId: CLIENT })

test('gültige Token: v2 und v1 (api://)', async () => {
  assert.deepEqual(await check(token()), { id: 'u-1', name: 'Test Person', email: 'test@example.test', login: 'test@example.test', groups: ['IT'] })
  const v1 = await check(token({ iss: `https://sts.windows.net/${TENANT}/`, aud: `api://${CLIENT}`, preferred_username: undefined, upn: 'v1@example.test' }))
  assert.equal(v1.email, 'v1@example.test')
  // email ist frei setzbar: zum Anzeigen ja, zum Vergleich mit Einladungen nein
  const only = await check(token({ preferred_username: undefined, email: 'fremd@example.test' }))
  assert.deepEqual([only.email, only.login], ['fremd@example.test', null])
})

test('abgewiesen', async () => {
  const no = async (t, msg) => assert.rejects(check(t), new RegExp(msg))
  await no(token({}, { key: other }), 'Signatur')
  await no(token({}, { kid: 'fremd' }), 'Schlüssel')
  await no(token({ tid: 'anderer' }), 'Aussteller')
  await no(token({ iss: 'https://evil.example/v2.0' }), 'Aussteller')
  await no(token({ aud: 'jemand-anders' }), 'Zielgruppe')
  await no(token({ exp: Math.floor(Date.now() / 1000) - 600 }), 'abgelaufen')
  await no(token({ scp: 'User.Read' }), 'Berechtigung')
  await no(token({ oid: undefined }), 'Objekt-ID')
  await no('kaputt', 'kein Token')
  // Signatur gilt für den Kopf: alg "none" darf nicht durchrutschen
  const [, body, sig] = token().split('.')
  await no(`${Buffer.from('{"alg":"none","kid":"k1"}').toString('base64url')}.${body}.${sig}`, 'Verfahren')
})

test('HTTP: Gesundheit, Anmeldeangaben, /api/me und Fehler', async (t) => {
  const s = await startServer(t)
  assert.deepEqual(await s.call('GET', '/health'), [200, { ok: true, version: '0.0.0-test' }])
  assert.equal((await s.call('GET', '/api/config'))[1].scope, `api://${CLIENT}/access_as_user`)
  assert.equal((await s.call('GET', '/api/me'))[0], 401)
  const [status, me] = await s.call('GET', '/api/me', token({ oid: 'chef', name: 'Chef' }))
  assert.deepEqual([status, me.name, me.role, me.status], [200, 'Chef', 'admin', 'active'])
  assert.equal((await s.call('DELETE', '/health'))[0], 405)
  assert.equal((await s.call('GET', '/api/gibt-es-nicht'))[0], 404)
  const raw = (body, type = 'application/json') => fetch(`${s.base}/api/invitations/preview`, { method: 'POST', headers: { 'content-type': type }, body }).then((r) => r.status)
  assert.equal(await raw('{}', 'text/plain'), 415)
  assert.equal(await raw('{kaputt'), 400)
  assert.equal(await raw('[]'), 400)
  assert.equal(await raw(JSON.stringify({ token: 'x'.repeat(70_000) })), 413)
})

test('Weboberfläche: Dateien, Seitenpfade, Schutz-Kopfzeilen', async (t) => {
  const dir = tempDir()
  const publicDir = join(dir, 'public')
  mkdirSync(join(publicDir, 'assets'), { recursive: true })
  writeFileSync(join(publicDir, 'index.html'), '<!doctype html>Nexora')
  writeFileSync(join(publicDir, 'assets', 'app-1.js'), '1')
  writeFileSync(join(dir, 'geheim.txt'), 'geheim')
  const s = await startServer(t, { dataDir: join(dir, 'data'), publicDir })
  const get = (path) => fetch(s.base + path)
  for (const path of ['/', '/benutzer', '/einladung']) {
    const r = await get(path)
    assert.equal(r.status, 200)
    assert.match(await r.text(), /Nexora/)
    const csp = r.headers.get('content-security-policy')
    assert.match(csp, /script-src 'self';/)
    assert.match(csp, /connect-src 'self' https:\/\/login\.microsoftonline\.com;/)
    assert.match(csp, /frame-ancestors 'none'/)
    assert.equal(r.headers.get('cache-control'), 'no-cache')
  }
  assert.match((await get('/assets/app-1.js')).headers.get('cache-control'), /immutable/)
  assert.equal((await get('/assets/fehlt.js')).status, 404)
  assert.equal((await get('/..%2fgeheim.txt')).status, 404)
  assert.equal((await get('/api/unbekannt')).status, 404) // API-Pfade nie als Seite beantworten
})
