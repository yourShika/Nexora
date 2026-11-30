import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignedIds } from './assign.js'
import { person, startServer, token } from './testing.js'

const NB = 'nb-z'
const chef = person('chef', 'Chef')
const anna = person('anna', 'Anna')
const ben = person('ben', 'Ben')
const ben2 = person('ben2', 'ben')
const gabi = token({ oid: 'gabi', name: 'Gabi', preferred_username: 'gabi@example.test', groups: ['Technik'] })

async function setup(t) {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  for (const who of [anna, ben, ben2, gabi]) await s.call('GET', '/api/me', who)
  await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Team' })
  const push = async (who, ops) => {
    const [status, r] = await s.call('POST', `/api/notebooks/${NB}/changes`, who, { sync: 2, device: 'pc', ops })
    assert.equal(status, 200, JSON.stringify(r))
  }
  const share = (subject, level) => s.call('PUT', `/api/notebooks/${NB}/shares`, anna, { kind: 'user', subject, level })
  const status = async (who, body = {}) => (await s.call('POST', '/api/notebooks/status', who, { known: [NB], ...body }))[1]
  const set = (props, id = 'r') => ({ id, set: { props } })
  await push(anna, [
    { id: NB, kind: 'notebook', set: { title: 'Team' } }, { id: 'list', kind: 'database', set: { title: 'LOP', parent_id: NB } },
    { id: 'r', kind: 'row', set: { title: 'Server neu starten', parent_id: 'list' } },
  ])
  await share('ben', 'edit')
  return { ...s, push, share, status, set }
}

test('Nur Namen, die noch im Punkt stehen, zählen als Konto', () => {
  assert.deepEqual([...assignedIds({ person: ['Ben', 'Lieferant'], personIds: { Ben: 'ben', Alt: 'alt' } })], ['ben'])
  assert.deepEqual([...assignedIds('{"person":"Ben","personIds":{"Ben":"ben"}}')], ['ben'])
  for (const p of [null, {}, { person: ['x'] }, { person: ['toString'], personIds: {} }, { person: ['x'], personIds: { x: 5 } }, { person: ['x'], personIds: 'x' }]) assert.equal(assignedIds(p).size, 0)
})

test('Mitglieder: nur aktive Konten mit Zugriff, auch über Gruppen, gleiche Namen sind unterscheidbar, erst ab Bearbeiten', async (t) => {
  const s = await setup(t)
  const list = async (who = anna) => (await s.call('GET', `/api/notebooks/${NB}/members`, who))
  assert.deepEqual((await list())[1].members.map((m) => [m.id, m.label]), [['anna', 'Anna'], ['ben', 'Ben']])
  await s.share('ben2', 'read')
  await s.share('gabi', 'manage')
  await s.call('PUT', `/api/notebooks/${NB}/shares`, gabi, { kind: 'group', subject: 'Technik', level: 'read' })
  await s.share('gabi', null)
  const labels = (await list())[1].members.map((m) => m.label)
  assert.deepEqual(labels, ['Anna', 'Ben (ben@example.test)', 'ben (ben2@example.test)', 'Gabi'])
  assert.equal((await list(ben2))[1].code, 'level')
  assert.equal((await list(chef))[1].code, 'no_access')
  await s.call('PATCH', '/api/admin/users/gabi', chef, { status: 'blocked' })
  assert.ok(!(await list())[1].members.some((m) => m.id === 'gabi'))
})

test('Zuweisen weckt die Person sofort, Gesehen gilt überall, Entziehen und Löschen nehmen es weg', async (t) => {
  const s = await setup(t)
  const first = await s.status(ben)
  const open = s.status(ben, { tag: first.tag, wait: 20_000 })
  await new Promise((r) => setTimeout(r, 100))
  await s.push(anna, [s.set({ person: ['Ben', 'Lieferant'], personIds: { Ben: 'ben' } })])
  const [a] = (await open).assigned
  assert.deepEqual([a.notebook, a.node, a.title, a.list, a.by], [NB, 'r', 'Server neu starten', 'LOP', 'Anna'])
  assert.equal((await s.status(anna)).assigned.length, 0)
  // Andere Änderungen melden nicht noch einmal
  await s.push(anna, [s.set({ status: 'offen' })])
  assert.equal((await s.status(ben)).assigned[0].at, a.at)
  await s.call('POST', '/api/notebooks/seen', anna, { items: [a] }) // fremde bleiben offen
  assert.equal((await s.status(ben)).assigned.length, 1)
  await s.call('POST', '/api/notebooks/seen', ben, { items: [a] })
  assert.equal((await s.status(ben)).assigned.length, 0)
  // Entzogen und wieder zugewiesen ist neu; ein verspätetes „Gesehen“ der alten Zuweisung ändert daran nichts
  await s.push(anna, [s.set({ person: ['Lieferant'] })])
  await new Promise((r) => setTimeout(r, 5))
  await s.push(anna, [s.set({ person: ['Ben'] })])
  await s.call('POST', '/api/notebooks/seen', ben, { items: [a] })
  assert.equal((await s.status(ben)).assigned.length, 1)
  await s.push(anna, [s.set({ person: null })])
  assert.equal((await s.status(ben)).assigned.length, 0)
  await s.push(anna, [s.set({ person: ['Ben'] })])
  await s.push(anna, [{ id: 'r', set: { deleted_at: '2026-11-30T00:00:00.000Z' } }])
  assert.equal((await s.status(ben)).assigned.length, 0)
  assert.equal((await s.call('POST', '/api/notebooks/seen', ben, { items: [{ node: 5 }] }))[0], 400)
})

test('Sich selbst, ohne Zugriff oder mit erfundener ID: keine Zuweisung; nach Entzug des Zugriffs ist sie weg', async (t) => {
  const s = await setup(t)
  await s.push(ben, [s.set({ person: ['Ben', 'Gabi', 'X'], personIds: { Ben: 'ben', Gabi: 'gabi', X: 'gibt-es-nicht' } })])
  for (const who of [ben, gabi]) assert.equal((await s.status(who)).assigned.length, 0)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, 0)
  await s.push(anna, [{ id: 'r2', kind: 'row', set: { title: 'Neu', parent_id: 'list', props: { person: ['Ben'], personIds: { Ben: 'ben' } } } }])
  assert.equal((await s.status(ben)).assigned[0].title, 'Neu')
  await s.share('ben', null)
  assert.equal((await s.status(ben)).assigned.length, 0)
})
