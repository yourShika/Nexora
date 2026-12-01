import { test } from 'node:test'
import assert from 'node:assert/strict'
import { person, startServer } from '../server/testing.js'
import { listErrors } from '../server/logs.js'
import { sendErrors } from './errorsend.js'

async function setup(t) {
  const s = await startServer(t)
  const [chef, anna] = [person('chef'), person('anna')]
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  const pc = { log: [], settings: new Map(), calls: [], offline: false }
  pc.add = (code, at = Date.now()) => pc.log.push({ at, version: '0.64.0', area: 'team', kind: 'Error', code, message: '', place: '', titel: 'Geheim' })
  pc.send = () => sendErrors({
    read: async () => [...pc.log], get: async (k) => pc.settings.get(k), set: async (k, v) => void pc.settings.set(k, v),
    api: async (method, path, body) => {
      if (pc.offline) throw new Error('offline')
      pc.calls.push(method)
      assert.ok(!JSON.stringify(body ?? '').includes('Geheim'))
      const [status, data] = await s.call(method, path, anna, body)
      if (status !== 200) throw new Error(data.error)
      return data
    },
  })
  const collect = (appErrors) => s.call('PUT', '/api/admin/settings/logs', chef, { auditDays: 0, errorDays: 30, appErrors })
  const codes = () => listErrors(s.db).map((e) => `${e.code}x${e.count}`).sort()
  return { pc, collect, codes }
}

test('Ausgeschaltet geht nichts raus, auch später nicht; eingeschaltet jeder Fehler genau einmal', async (t) => {
  const { pc, collect, codes } = await setup(t)
  assert.equal(await pc.send(), 0)
  assert.deepEqual(pc.calls, []) // ohne Fehler wird auch nicht gefragt
  pc.add('AUS')
  assert.equal(await pc.send(), 0)
  assert.deepEqual(pc.calls, ['GET'])
  await collect(true)
  assert.equal(await pc.send(), 0)
  pc.add('AN', Date.now() + 5)
  for (let i = 0; i < 60; i++) pc.add('VIELE', Date.now() + 10 + i)
  assert.equal(await pc.send(), 61)
  assert.equal(await pc.send(), 0)
  assert.deepEqual(codes(), ['ANx1', 'VIELEx60'])
})

test('Lange ohne Verbindung: Fehler von vor dem Einschalten werden verworfen, spätere gesendet', async (t) => {
  const { pc, collect, codes } = await setup(t)
  pc.offline = true
  pc.add('ALT', Date.now() - 60_000)
  await assert.rejects(pc.send())
  assert.equal(pc.settings.size, 0) // ohne Antwort ist nichts entschieden
  await collect(true)
  pc.add('NEU', Date.now() + 5)
  pc.offline = false
  assert.equal(await pc.send(), 1)
  assert.deepEqual(codes(), ['NEUx1'])
  // Zwischendurch aus und wieder an
  await collect(false)
  pc.add('PAUSE', Date.now() + 10)
  await new Promise((r) => setTimeout(r, 30))
  await collect(true)
  assert.equal(await pc.send(), 0)
  assert.deepEqual(codes(), ['NEUx1'])
})
