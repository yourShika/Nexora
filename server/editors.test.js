import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { createHash } from 'node:crypto'
import { openDb } from './app.js'
import { person, startServer, tempDir } from './testing.js'

const NB = 'nb-e'
const [chef, anna, ben, cleo] = [['chef', 'Chef'], ['anna', 'Anna'], ['ben', 'Ben'], ['cleo', 'Anna']].map((p) => person(...p)) // cleo heißt auch Anna
const seed = createHash('sha256').update('x').digest('hex').slice(0, 32)
const textUpdate = (word) => {
  const doc = new Y.Doc()
  doc.getText('t').insert(0, word)
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
}

async function setup(t) {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  for (const who of [anna, ben, cleo]) await s.call('GET', '/api/me', who)
  const create = async (id) => {
    await s.call('POST', '/api/notebooks', anna, { id, title: 'Team' })
    await s.push(anna, [{ id, kind: 'notebook', set: { title: 'Team' } }], id)
  }
  s.push = async (who, ops, id = NB) => {
    const [status, r] = await s.call('POST', `/api/notebooks/${id}/changes`, who, { sync: 3, device: `pc-${who.length}`, ops })
    assert.equal(status, 200, JSON.stringify(r))
    return r.results
  }
  s.share = (subject, level, id = NB) => s.call('PUT', `/api/notebooks/${id}/shares`, anna, { kind: 'user', subject, level })
  s.writers = (who, node = 'p', id = NB) => s.call('GET', `/api/notebooks/${id}/writers?node=${node}`, who)
  s.ids = async (who, node, id) => (await s.writers(who, node, id))[1].writers.map((w) => w.id)
  await create(NB)
  await s.share('ben', 'edit')
  await s.share('cleo', 'edit')
  return { ...s, create }
}

test('Schreibende: jedes Konto mit seinem letzten Beitrag, ich selbst nie, gleiche Namen bleiben getrennt', async (t) => {
  const s = await setup(t)
  const [first] = await s.push(anna, [{ id: 'p', kind: 'page', set: { title: 'Runbook', parent_id: NB }, body: 'eins' }])
  assert.deepEqual(await s.ids(anna), [])
  const [w] = (await s.writers(ben))[1].writers
  assert.deepEqual([w.id, w.name, w.seed, w.pos], ['anna', 'Anna', '', first.bodyRev])
  // Nur Titel oder Ort geändert, oder derselbe Text noch einmal: kein Beitrag zum Text
  await s.push(ben, [{ id: 'p', set: { title: 'Neu' } }])
  await s.push(ben, [{ id: 'p', body: 'eins', base: first.bodyRev }])
  assert.deepEqual(await s.ids(anna), [])
  const [second] = await s.push(cleo, [{ id: 'p', body: 'zwei', base: first.bodyRev }])
  assert.deepEqual((await s.writers(anna))[1].writers.map((x) => [x.id, x.name, x.pos]), [['cleo', 'Anna', second.bodyRev]])
  // Abgelehnter Text zählt nicht
  assert.ok((await s.push(ben, [{ id: 'p', body: 'alt', base: first.bodyRev }]))[0].conflict)
  assert.deepEqual(await s.ids(anna), ['cleo'])
})

// Anna ändert nur das Markdown einer zweiten Seite; Ben sieht sie als Schreibende mit dem Stand des Textes
async function startMarkdown(s) {
  const [a] = await s.push(cleo, [{ id: 'q', kind: 'page', set: { parent_id: NB }, body: 'eins' }])
  await s.push(cleo, [{ id: 'q', body: 'zwei', base: a.bodyRev, text: { seed, seq: 0, update: textUpdate('x'), sv: '' } }])
  await s.push(anna, [{ id: 'q', body: 'boese', text: { seed, seq: 1, update: '', sv: '' } }])
  return (await s.ids(ben, 'q')).filter((id) => id !== 'cleo')
}

test('Schreibende im gemeinsamen Text: über die offene Seite und den Abgleich, auch wenn das Markdown etwas anderes sagt', async (t) => {
  const s = await setup(t)
  const [first] = await s.push(anna, [{ id: 'p', kind: 'page', set: { parent_id: NB }, body: 'eins' }])
  const live = (who, word) => s.call('POST', `/api/notebooks/${NB}/live`, who, { sync: 3, node: 'p', session: 's', seed, base: first.bodyRev, update: word && textUpdate(word) })
  assert.equal((await live(ben, 'a'))[1].seq, 1)
  await live(cleo) // schaut nur
  assert.deepEqual((await s.writers(anna))[1].writers.map((x) => [x.id, x.seed, x.pos]), [['ben', seed, 1]])
  // Änderung im Text, aber unverändertes Markdown
  await s.push(cleo, [{ id: 'p', body: 'eins', text: { seed, seq: 1, update: textUpdate('b'), sv: '' } }])
  assert.deepEqual((await s.writers(anna))[1].writers.map((x) => [x.id, x.pos]).sort(), [['ben', 1], ['cleo', 2]])
  // Anderes Markdown, ohne am Text etwas zu ändern
  const only = await startMarkdown(s)
  assert.deepEqual(only, ['anna'])
  await live(ben, 'c')
  assert.deepEqual((await s.writers(anna))[1].writers.map((x) => [x.id, x.pos]), [['ben', 3], ['cleo', 2]])
})

test('Schreibende: nur mit Zugriff; nach einem Umzug bleiben die früheren, auch nach Beenden und neuem Teilen', async (t) => {
  const s = await setup(t)
  await s.push(ben, [{ id: 'p', kind: 'page', set: { parent_id: NB }, body: 'von Ben' }])
  assert.equal((await s.writers(chef))[1].code, 'no_access')
  await s.create('nb-2')
  await s.push(anna, [{ id: 'p', kind: 'page', set: { parent_id: 'nb-2' }, body: 'von Ben' }], 'nb-2')
  const [w] = (await s.writers(anna, 'p', 'nb-2'))[1].writers
  assert.equal(w.id, 'ben')
  assert.equal(w.seed, '')
  // Wer das alte Notizbuch nicht sieht, erfährt über eine fremde ID keine Namen
  await s.call('POST', '/api/notebooks', chef, { id: 'nb-3', title: 'x' })
  await s.push(chef, [{ id: 'nb-3', kind: 'notebook', set: { title: 'x' } }, { id: 'p', kind: 'page', set: { parent_id: 'nb-3' }, body: 'y' }], 'nb-3')
  assert.deepEqual(await s.ids(chef, 'p', 'nb-3'), [])
  await s.call('DELETE', `/api/notebooks/${NB}`, anna)
  await s.create(NB)
  assert.deepEqual(await s.ids(anna), ['ben'])
})

test('Umstellung: Namen werden nur bei Eindeutigkeit zum Konto, ohne Namen unbekannt', (t) => {
  const dir = tempDir()
  let db = openDb(dir)
  // Stand vor dieser Version nachstellen
  db.exec('DROP TABLE editors; DROP TABLE devices; DROP TABLE errors; DROP INDEX audit_time; ALTER TABLE files DROP COLUMN unused_since; PRAGMA user_version = 5')
  const user = db.prepare("INSERT INTO users (id, name, first_seen, last_seen, role, status) VALUES (?, ?, '', '', 'member', 'active')")
  for (const u of [['a1', 'Anna'], ['a2', 'Anna'], ['b', 'Ben']]) user.run(...u)
  const node = db.prepare("INSERT INTO nodes (notebook_id, id, rev, kind, title, sort, created_at, body, body_rev, authors, updated_by) VALUES ('n', ?, 9, 'page', '', 0, '', ?, 7, ?, 'b')")
  node.run('p1', 'x', '["Anna","Ben"]')
  node.run('p2', 'x', '[]')
  node.run('p3', '', '[]')
  db.prepare("INSERT INTO texts (notebook_id, node_id, seed, seq, body_seq, sent_seq, state, writers) VALUES ('n', 'p1', 's', 4, 4, 4, x'00', '[\"Cem\"]')").run()
  db.close()
  db = openDb(dir)
  t.after(() => db.close())
  assert.deepEqual(db.prepare('SELECT node_id, user_id, seed, pos FROM editors ORDER BY node_id, user_id').all().map((r) => Object.values(r)), [
    ['p1', 'alt:Anna', 's', 4], ['p1', 'alt:Cem', 's', 4], ['p1', 'b', 's', 4], ['p2', 'alt:', '', 7],
  ])
})
