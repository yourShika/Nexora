import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { installerName } from './download.js'
import { invitationMail } from './mail.js'
import { person, startServer, tempDir, token } from './testing.js'

const chef = person('chef', 'Chef')
const invite = async (s, id, role = 'member') => (await s.call('POST', '/api/admin/invitations', chef, { email: `${id}@example.test`, role }))[1]
const me = async (s, who) => (await s.call('GET', '/api/me', who))[1]

test('Dateiname: nur die Adresse aus NEXORA_PUBLIC_URL, sonst ohne Voreinstellung', () => {
  assert.equal(installerName('https://nexora.firma.local'), 'Nexora-Setup--nexora.firma.local.exe')
  assert.equal(installerName('https://nexora.firma.local:8443'), 'Nexora-Setup--nexora.firma.local_p8443.exe')
  assert.equal(installerName('https://bücher.example.test'), 'Nexora-Setup--xn--bcher-kva.example.test.exe')
  for (const url of [undefined, 'http://localhost:8080', 'https://[::1]', 'kein url']) assert.equal(installerName(url), 'Nexora-Setup.exe')
})

test('Download ohne Anmeldung, unverändert, der Name kommt nie aus der Anfrage', async (t) => {
  const downloadDir = tempDir()
  const data = Buffer.from('MZ Testinstaller')
  writeFileSync(join(downloadDir, '.gitkeep'), '')
  writeFileSync(join(downloadDir, 'Nexora_1.2.3_x64-setup.exe'), data)
  const s = await startServer(t, { downloadDir })
  const sha256 = createHash('sha256').update(data).digest('hex')
  assert.deepEqual((await s.call('GET', '/api/app'))[1], {
    installer: { version: '1.2.3', size: data.length, sha256, name: 'Nexora-Setup--nexora.example.test.exe', preset: true }, server: 'https://nexora.example.test',
  })
  const res = await fetch(`${s.base}/api/app/download`, { headers: { host: 'boese.example', 'x-forwarded-host': 'boese.example' } })
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="Nexora-Setup--nexora.example.test.exe"')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), data)
})

test('Ohne Installer im Image: klare Antwort, der Server läuft', async (t) => {
  for (const downloadDir of [tempDir(), join(tempDir(), 'fehlt'), undefined]) {
    const s = await startServer(t, { downloadDir })
    assert.equal((await s.call('GET', '/api/app'))[1].installer, null)
    assert.deepEqual((await s.call('GET', '/api/app/download')).map((x) => x.code ?? x), [404, 'no_installer'])
  }
})

test('Mitglieder brauchen nur die App: die Einladung gilt beim ersten Anmelden mit der eingeladenen Adresse', async (t) => {
  const s = await startServer(t)
  await me(s, chef)
  const a = await invite(s, 'mia')
  assert.equal((await s.call('POST', '/api/invitations/preview', null, { token: a.link.split('#')[1] }))[1].role, 'member')
  // Groß- und Kleinschreibung ist egal, nur der Anmeldename zählt
  assert.equal((await me(s, token({ oid: 'betrug', preferred_username: 'betrug@example.test', email: 'mia@example.test' }))).code, 'not_invited')
  assert.equal((await me(s, token({ oid: 'ohne', preferred_username: undefined, email: 'mia@example.test' }))).code, 'not_invited')
  const r = await me(s, token({ oid: 'mia', name: 'Mia', preferred_username: 'MIA@Example.test' }))
  assert.deepEqual([r.role, r.status], ['member', 'active'])
  assert.equal((await s.call('GET', '/api/admin/users', chef))[1].invitations.length, 0)
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'invite.accept' AND target = 'mia@example.test'").get().n, 1)
  // Benutzt ist benutzt: ein anderes Konto mit derselben Adresse kommt damit nicht mehr herein, auch nicht mit dem Link
  assert.equal((await me(s, token({ oid: 'mia2', preferred_username: 'mia@example.test' }))).code, 'not_invited')
  assert.equal((await s.call('POST', '/api/invitations/accept', person('mia2'), { token: a.link.split('#')[1] }))[0], 410)
})

test('Ohne Link gelten keine Admin-, abgelaufenen, zurückgezogenen oder gesperrten Einladungen', async (t) => {
  const s = await startServer(t)
  await me(s, chef)
  const admin = await invite(s, 'anna', 'admin')
  const denied = await me(s, person('anna'))
  assert.deepEqual([denied.code, /Link im Browser/.test(denied.error)], ['not_invited', true])
  assert.equal((await s.call('POST', '/api/invitations/accept', person('anna'), { token: admin.link.split('#')[1] }))[1].role, 'admin')

  const late = await invite(s, 'tom')
  s.db.prepare('UPDATE invitations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), late.invitation.id)
  assert.equal((await me(s, person('tom'))).code, 'not_invited')
  const back = await invite(s, 'ute')
  await s.call('DELETE', `/api/admin/invitations/${back.invitation.id}`, chef)
  assert.equal((await me(s, person('ute'))).code, 'not_invited')

  await invite(s, 'max')
  await me(s, person('max'))
  await s.call('PATCH', '/api/admin/users/max', chef, { status: 'blocked' })
  s.db.prepare("UPDATE invitations SET status = 'open' WHERE email = 'max@example.test'").run()
  assert.equal((await me(s, person('max'))).code, 'blocked')
})

test('Wartet jemand noch auf Bestätigung, zählt eine neue Einladung an die eigene Adresse', async (t) => {
  const s = await startServer(t)
  await me(s, chef)
  const other = await invite(s, 'alias')
  await s.call('POST', '/api/invitations/accept', person('mia'), { token: other.link.split('#')[1] })
  assert.equal((await me(s, person('mia'))).code, 'pending')
  await invite(s, 'mia')
  assert.equal((await me(s, person('mia'))).status, 'active')
  assert.equal((await s.call('GET', '/api/admin/users', chef))[1].invitations.length, 0)
})

test('Mail: Mitglieder laden die App, Administratoren nehmen im Browser an, Namen sind maskiert', () => {
  const base = { to: 'x@example.test', inviter: '<b>Chef</b>', link: 'https://nexora.example.test/einladung#abc', expires: '2026-12-07T10:00:00.000Z' }
  const member = invitationMail({ ...base, role: 'member' })
  assert.match(member.text, /Nexora herunterladen:\nhttps:\/\/nexora\.example\.test\/einladung#abc\n/)
  assert.match(member.text, /7\. Dezember 2026/)
  assert.match(member.html, />Nexora herunterladen<\/a>/)
  assert.ok(!member.html.includes('<b>Chef') && !member.html.includes('/api/app/download'))
  assert.match(invitationMail({ ...base, role: 'admin' }).html, />Einladung annehmen<\/a>/)
})
