import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setSetting } from './db.js'
import { deviceOf } from './devices.js'
import { older, overview } from './overview.js'
import { person, startServer } from './testing.js'

const ID = (n) => `geraet-${n}-`.padEnd(24, 'x')

async function setup(t) {
  const s = await startServer(t, { version: '0.63.0' })
  // Wie team.rs: Kennung, Name und Version bei jeder Anfrage
  const app = async (who, id, method, path, { name = 'PC-ÄÖ', version = '0.63.0', body } = {}) => {
    const res = await fetch(s.base + path, {
      method,
      headers: { authorization: `Bearer ${person(who)}`, 'content-type': 'application/json', 'x-nexora-device': id, 'x-nexora-name': encodeURIComponent(name), 'x-nexora-version': version },
      body: body && JSON.stringify(body),
    })
    return [res.status, await res.json()]
  }
  const chef = person('chef')
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  return { ...s, app, chef }
}

test('Kopfzeilen: nur gültige Kennungen, Namen ohne Steuerzeichen und begrenzt', () => {
  const of = (id, name, version) => deviceOf({ 'x-nexora-device': id, 'x-nexora-name': name, 'x-nexora-version': version })
  assert.equal(deviceOf({}), null)
  assert.equal(of('kurz'), null)
  assert.equal(of(`${ID(1)}' OR 1`), null)
  assert.deepEqual(of(ID(1), 'PC%0A1', '1.2.3'), { id: ID(1), name: 'PC1', version: '1.2.3' })
  assert.deepEqual(of(ID(1), '%E0%A4%A', '<b>'), { id: ID(1), name: '', version: '' })
  assert.equal(of(ID(1), 'x'.repeat(500)).name.length, 64)
})

test('Geräte: jede Person sieht nur ihre eigenen, Admins alle, Browser zählen nicht, keine IP-Adresse', async (t) => {
  const { app, call, chef, db } = await setup(t)
  await app('anna', ID(1), 'GET', '/api/me')
  await app('anna', ID(2), 'GET', '/api/me', { name: 'Laptop' })
  await app('ben', ID(3), 'GET', '/api/me')
  const [, own] = await app('anna', ID(1), 'GET', '/api/devices')
  assert.deepEqual(own.devices.map((d) => [d.name, d.current]).sort(), [['Laptop', false], ['PC-ÄÖ', true]])
  assert.deepEqual((await call('GET', '/api/devices', chef))[1].devices, [])
  const [, all] = await call('GET', '/api/admin/users', chef)
  assert.deepEqual(all.devices.map((d) => d.userId).sort(), ['anna', 'anna', 'ben'])
  assert.equal((await app('anna', ID(1), 'GET', '/api/admin/users'))[0], 403)
  assert.equal((await app('anna', ID(1), 'DELETE', `/api/admin/users/ben/devices/${ID(3)}`))[0], 403)
  assert.equal((await app('anna', ID(1), 'DELETE', `/api/devices/${ID(3)}`))[0], 404)
  assert.deepEqual(db.prepare('SELECT name FROM pragma_table_info(?)').all('devices').map((c) => c.name), ['user_id', 'id', 'name', 'version', 'first_seen', 'last_seen', 'ended_at'])
})

test('Abmelden: gilt sofort, auch für offene Anfragen, nur für dieses Gerät, und steht im Protokoll', async (t) => {
  const { app, call, chef, db } = await setup(t)
  for (const n of [1, 2]) await app('anna', ID(n), 'GET', '/api/me')
  const [, first] = await app('anna', ID(1), 'POST', '/api/notebooks/status', { body: {} })
  const open = app('anna', ID(1), 'POST', '/api/notebooks/status', { body: { tag: first.tag, wait: 20_000 } })
  await new Promise((r) => setTimeout(r, 200))
  const began = Date.now()
  assert.equal((await call('DELETE', `/api/admin/users/anna/devices/${ID(1)}`, chef))[0], 200)
  const [status, body] = await open
  assert.deepEqual([status, body.code], [401, 'device_ended'])
  assert.ok(Date.now() - began < 3000, 'offene Anfrage endet sofort')
  const seen = db.prepare("SELECT last_seen FROM users WHERE id = 'anna'").get().last_seen
  assert.equal((await app('anna', ID(1), 'GET', '/api/me'))[1].code, 'device_ended')
  assert.equal(db.prepare("SELECT last_seen FROM users WHERE id = 'anna'").get().last_seen, seen)
  assert.equal((await app('anna', ID(2), 'GET', '/api/me'))[0], 200)
  assert.equal((await app('anna', ID(4), 'GET', '/api/me'))[0], 200) // neu angemeldet: neue Kennung
  assert.equal((await app('ben', ID(1), 'GET', '/api/me'))[0], 200) // dieselbe Kennung bei jemand anderem zählt nicht
  assert.deepEqual({ ...db.prepare("SELECT name, version FROM devices WHERE user_id = 'anna' AND id = ?").get(ID(1)) }, { name: '', version: '' })
  // Selbst abgemeldet, und ein zweites Mal geht es nicht
  assert.equal((await app('anna', ID(4), 'DELETE', `/api/devices/${ID(2)}`))[0], 200)
  assert.equal((await app('anna', ID(4), 'DELETE', `/api/devices/${ID(2)}`))[0], 404)
  const [, log] = await call('GET', '/api/admin/audit?area=user', chef)
  assert.deepEqual(log.entries.filter((e) => e.action === 'user.device').map((e) => [e.actor, e.target, e.detail]), [['anna', 'anna', 'PC-ÄÖ abgemeldet'], ['chef', 'anna', 'PC-ÄÖ abgemeldet']])
})

test('Letzte Aktivität wird höchstens einmal je Minute geschrieben, eine neue Version sofort', async (t) => {
  const { app, db } = await setup(t)
  const row = () => db.prepare('SELECT version, last_seen FROM devices').get()
  await app('anna', ID(1), 'GET', '/api/me', { version: '0.62.0' })
  const before = row()
  await new Promise((r) => setTimeout(r, 20))
  await app('anna', ID(1), 'GET', '/api/me', { version: '0.62.0' })
  assert.deepEqual(row(), before)
  await app('anna', ID(1), 'GET', '/api/me')
  assert.equal(row().version, '0.63.0')
  db.exec("UPDATE devices SET last_seen = '2020-01-01T00:00:00.000Z'")
  await app('anna', ID(1), 'GET', '/api/me')
  assert.ok(row().last_seen > '2026')
})

test('Übersicht: nur für Admins, Hinweise nur bei echten Problemen', async (t) => {
  assert.deepEqual([older('0.9.0', '0.10.0'), older('1.0.0', '0.99.9'), older('0.63.0', '0.63.0')], [true, false, false])
  const { app, call, chef, db, dataDir } = await setup(t)
  assert.equal((await app('anna', ID(1), 'GET', '/api/admin/overview'))[0], 403)
  assert.equal((await call('GET', '/api/admin/overview', chef))[0], 200)
  const now = new Date()
  const hints = (freeSpace = 1e12) => overview(db, { version: '0.63.0', dataDir, publicUrl: 'https://x.test', freeSpace }, now).hints.map((h) => h.text)
  const last = (ms) => setSetting(db, 'backup.last', { at: new Date(now - ms).toISOString(), ok: true })
  setSetting(db, 'backup', { enabled: true, time: '02:00', keep: 14 })
  last(3600e3)
  assert.deepEqual(hints(), [])
  await app('anna', ID(1), 'GET', '/api/me', { version: '0.62.0' })
  last(72 * 3600e3)
  assert.deepEqual(hints(1e6), ['Die letzte Sicherung ist älter als zwei Tage.', 'Auf dem Server sind weniger als 2 GB frei.', 'Ein Gerät nutzt eine ältere Nexora-Version.'])
  setSetting(db, 'backup.last', { at: now.toISOString(), ok: false, error: 'Kein Speicherplatz mehr frei.' })
  setSetting(db, 'backup', { enabled: false, time: '02:00', keep: 14 })
  assert.deepEqual(hints().slice(0, 2), ['Die letzte Sicherung ist fehlgeschlagen. Kein Speicherplatz mehr frei.', 'Die tägliche Sicherung ist ausgeschaltet.'])
})
