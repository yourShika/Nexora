// Gemeinsame Texte, offene Anfragen und frühere Fassungen
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { person, startServer } from './testing.js'
import { keepVersion, listVersions, cleanVersions } from './texts.js'
import { publishTexts } from './notebooks.js'

let NB = '' // je Test ein eigenes: Schreibmarken liegen nur im Speicher
const chef = person('chef', 'Chef')
const anna = person('anna', 'Anna')
const ben = person('ben', 'Ben')
const SEED = 'a'.repeat(32)
const b64 = (u) => Buffer.from(u).toString('base64')
const from = (s) => Buffer.from(s, 'base64')
// Fester Ausgangsstand wie in der App: gleiche Herkunft auf jedem PC
function start(text) {
  const doc = new Y.Doc()
  doc.clientID = 1
  doc.getText('t').insert(0, text)
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}
const all = (doc) => b64(Y.encodeStateAsUpdate(doc))
const sv = (doc) => b64(Y.encodeStateVector(doc))
const read = (doc) => doc.getText('t').toString()

async function setup(t) {
  NB = `nb-${crypto.randomUUID()}`
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  for (const who of [anna, ben]) await s.call('GET', '/api/me', who)
  await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Live' })
  const push = (who, ops) => s.call('POST', `/api/notebooks/${NB}/changes`, who, { sync: 3, device: 'pc', ops })
  const pull = async (who = anna, since = '0') => (await s.call('GET', `/api/notebooks/${NB}/changes?since=${since}`, who))[1]
  const node = async (id = 'page') => (await pull()).nodes.find((n) => n.id === id)
  const share = (subject, level) => s.call('PUT', `/api/notebooks/${NB}/shares`, anna, { kind: 'user', subject, level })
  const live = (who, body) => s.call('POST', `/api/notebooks/${NB}/live`, who, { sync: 3, node: 'page', session: 's1', seed: SEED, ...body })
  await push(anna, [
    { id: NB, kind: 'notebook', set: { title: 'Live' } },
    { id: 'page', kind: 'page', set: { title: 'Seite', parent_id: NB }, body: 'Hallo' },
  ])
  const { bodyRev } = await node()
  return { ...s, push, pull, node, share, live, base: bodyRev }
}

test('Alte Apps dürfen nicht mehr schreiben, lesen aber weiter', async (t) => {
  const s = await setup(t)
  for (const path of ['changes', 'live']) {
    const [status, e] = await s.call('POST', `/api/notebooks/${NB}/${path}`, anna, { device: 'alt', ops: [], node: 'page', session: 'x', seed: SEED })
    assert.deepEqual([status, e.code], [426, 'update_required'])
  }
  assert.equal((await s.pull()).nodes.length, 2)
  assert.equal((await s.call('GET', '/api/notebooks', anna))[1].sync, 3)
})

test('Zwei schreiben gleichzeitig: beides bleibt, auch doppelt und in falscher Reihenfolge gesendet', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const a = start('Hallo')
  const b = start('Hallo')
  a.getText('t').insert(5, ' von Anna')
  b.getText('t').insert(0, 'Ben: ')
  const first = await s.live(anna, { base: s.base, update: all(a), sv: sv(a) })
  assert.equal(first[0], 200, JSON.stringify(first[1]))
  const second = (await s.live(ben, { base: s.base, update: all(b), sv: sv(b) }))[1]
  Y.applyUpdate(b, from(second.update))
  assert.equal(read(b), 'Ben: Hallo von Anna')
  const again = (await s.live(anna, { update: all(a), sv: sv(a), seq: 1 }))[1]
  Y.applyUpdate(a, from(again.update))
  assert.deepEqual([read(a), again.seq], [read(b), 2]) // nichts Neues: die Nummer bleibt

  // Markdown übernimmt der Server nur von einer App, die alles kennt
  const op = (seq, body, doc) => ({ id: 'page', body, base: s.base, text: { seed: SEED, seq, update: '', sv: sv(doc) } })
  const stale = (await s.push(ben, [op(1, 'veraltet', start('Hallo'))]))[1].results[0]
  assert.deepEqual([stale.conflict, stale.text.current], [undefined, false])
  const late = start('Hallo')
  Y.applyUpdate(late, from(stale.text.update))
  assert.equal(read(late), 'Ben: Hallo von Anna')
  assert.equal((await s.node()).body, 'Hallo')
  assert.equal((await s.push(ben, [op(2, read(b), b)]))[1].results[0].text.current, true)
  const n = await s.node()
  assert.deepEqual([n.body, n.text.seq, n.text.current], ['Ben: Hallo von Anna', 2, true])
  const full = new Y.Doc()
  Y.applyUpdate(full, from(n.text.state))
  assert.equal(read(full), n.body)
  // Noch einmal dasselbe: keine neue Nummer, sonst holen alle den Eintrag ständig neu
  const { cursor } = await s.pull()
  await s.push(anna, [op(2, n.body, a)])
  assert.equal((await s.pull()).cursor, cursor)
})

test('Falscher Ausgangsstand, kaputte Daten, freie Seite und Ersetzen', async (t) => {
  const s = await setup(t)
  const a = start('Hallo')
  a.getText('t').insert(5, '!')
  assert.equal((await s.live(anna, { base: s.base - 1, update: all(a) }))[1].code, 'text_replaced')
  for (const update of ['%%%', b64(Buffer.from([255, 255, 255, 1])), 5]) assert.equal((await s.live(anna, { base: s.base, update }))[0], 400, String(update))
  assert.equal((await s.live(anna, { base: s.base, seed: 'x' }))[0], 400)
  assert.equal((await s.live(anna, { base: s.base, node: 'gibt-es-nicht' }))[1].code, 'page_gone')
  assert.equal((await s.live(anna, { base: s.base, update: all(a) }))[1].seq, 1)
  assert.equal((await s.live(anna, { base: s.base, seed: 'b'.repeat(32) }))[1].code, 'text_replaced')
  assert.equal((await s.push(anna, [{ id: 'page', body: 'x', base: s.base, text: { seed: 'b'.repeat(32), seq: 0, update: all(a), sv: '' } }]))[1].results[0].conflict, true)
  // Den ganzen Text einfach ersetzen geht bei einem gemeinsamen Text nicht
  assert.equal((await s.push(anna, [{ id: 'page', body: 'überschrieben', base: s.base }]))[1].results[0].conflict, true)
  const free = '<!-- nexora:canvas -->\n'
  assert.equal((await s.push(anna, [{ id: 'page', body: free, base: s.base }]))[1].results[0].conflict, true) // noch nicht alles gespeichert
  const saved = (await s.push(anna, [{ id: 'page', body: 'Hallo!', base: s.base, text: { seed: SEED, seq: 1, update: '', sv: sv(a) } }]))[1].results[0]
  assert.equal((await s.push(anna, [{ id: 'page', body: free, base: saved.bodyRev }]))[1].results[0].conflict, undefined)
  const n = await s.node()
  assert.deepEqual([n.body, n.text], [free, undefined])
  // Wer noch den alten Text offen hat, kommt damit nicht in die neue Seite; mit deren Stand beginnt ein neuer gemeinsamer Text
  assert.equal((await s.live(anna, { base: s.base, update: all(a) }))[1].code, 'text_replaced')
  const b = start('frei')
  assert.equal((await s.live(anna, { base: n.bodyRev, seed: 'c'.repeat(32), update: all(b), sv: sv(b) }))[1].seq, 1)
  assert.equal((await s.live(anna, { base: n.bodyRev, update: all(a) }))[1].code, 'text_replaced')
  // Innerhalb der freien Seite geht einfaches Ersetzen nicht, zurück zur normalen Seite schon, sobald alles gespeichert ist
  assert.equal((await s.push(anna, [{ id: 'page', body: `${free}x`, base: n.bodyRev }]))[1].results[0].conflict, true)
  assert.equal((await s.push(anna, [{ id: 'page', body: 'normal', base: n.bodyRev }]))[1].results[0].conflict, true)
  const kept = (await s.push(anna, [{ id: 'page', body: `${free}y`, base: n.bodyRev, text: { seed: 'c'.repeat(32), seq: 1, update: '', sv: sv(b) } }]))[1].results[0]
  assert.equal((await s.push(anna, [{ id: 'page', body: 'normal', base: kept.bodyRev }]))[1].results[0].conflict, undefined)
  const back = await s.node()
  assert.deepEqual([back.body, back.text], ['normal', undefined])
})

test('Rechte und Schreibmarken: Lesende bekommen alles, bleiben aber unsichtbar und können nichts ändern', async (t) => {
  const s = await setup(t)
  const a = start('Hallo')
  a.getText('t').insert(5, '!')
  assert.equal((await s.live(ben, { base: s.base }))[1].code, 'no_access')
  await s.share('ben', 'read')
  assert.equal((await s.live(ben, { base: s.base, update: all(a) }))[1].code, 'level')
  assert.equal((await s.live(ben, { base: s.base, caret: { anchor: 1 } }))[1].code, 'level')
  // Offene Anfrage: Antwort kommt sofort mit der Änderung, Name aus der Anmeldung
  const began = Date.now()
  const open = s.live(ben, { base: s.base, session: 'leser', wait: 20_000 })
  await new Promise((r) => setTimeout(r, 100))
  await s.live(anna, { base: s.base, update: all(a), sv: sv(a), caret: { anchor: 3, name: 'Chef' } })
  const r = (await open)[1]
  assert.ok(Date.now() - began < 3000)
  const doc = start('Hallo')
  if (r.update) Y.applyUpdate(doc, from(r.update))
  assert.deepEqual([read(doc), r.level], ['Hallo!', 'read'])
  const seen = (await s.live(ben, { session: 'leser', seq: 1 }))[1]
  assert.deepEqual(seen.carets.map((c) => [c.name, c.user, c.caret.anchor]), [['Anna', 'anna', 3]])
  assert.equal((await s.live(anna, { seq: 1 }))[1].carets.length, 0) // sich selbst und Lesende sieht niemand
  // Aufhören zu schreiben weckt die anderen
  const gone = s.live(ben, { session: 'leser', seq: 1, version: seen.version, wait: 20_000 })
  await new Promise((r2) => setTimeout(r2, 100))
  await s.live(anna, { seq: 1, caret: null })
  assert.equal((await gone)[1].carets.length, 0)
})

test('Offene Anfrage endet, wenn Recht oder Konto entzogen werden', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'read')
  const open = s.live(ben, { base: s.base, session: 'b', wait: 20_000 })
  await new Promise((r) => setTimeout(r, 100))
  await s.share('ben', null)
  const a = start('Hallo')
  a.getText('t').insert(5, ' geheim')
  await s.live(anna, { base: s.base, update: all(a) })
  const [status, e] = await open
  assert.deepEqual([status, e.code, e.update], [403, 'no_access', undefined])
  await s.share('ben', 'read')
  const blocked = s.live(ben, { seq: 1, session: 'b', wait: 20_000 })
  await new Promise((r) => setTimeout(r, 100))
  await s.call('PATCH', '/api/admin/users/ben', chef, { status: 'blocked' })
  await s.live(anna, { seq: 1, caret: { anchor: 1 } })
  assert.equal((await blocked)[1].code, 'blocked')
})

test('Status meldet Änderungen sofort, aber nur, wenn sie einen betreffen', async (t) => {
  const s = await setup(t)
  const ask = (who, body) => s.call('POST', '/api/notebooks/status', who, { known: [NB], ...body })
  const first = (await ask(ben, {}))[1]
  assert.equal((await ask(ben, { tag: first.tag }))[1].tag, first.tag)
  let done = false
  const open = ask(ben, { tag: first.tag, wait: 20_000 }).then((r) => ((done = true), r))
  await new Promise((r) => setTimeout(r, 100))
  await s.push(anna, [{ id: 'page', set: { title: 'Geht Ben nichts an' } }])
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(done, false)
  await s.share('ben', 'read')
  assert.equal((await open)[1].notebooks[0].id, NB)
})

test('Wer die Seite nicht offen hat, erfährt auch ohne gespeichertes Markdown davon, spätestens nach einem Neustart', async (t) => {
  const s = await setup(t)
  const a = start('Hallo')
  a.getText('t').insert(5, '!')
  const { cursor } = await s.pull()
  await s.live(anna, { base: s.base, update: all(a) })
  assert.equal((await s.pull()).cursor, cursor) // nicht bei jedem Tastendruck
  publishTexts(s.db)
  const n = (await s.pull(anna, cursor)).nodes[0]
  assert.deepEqual([n.id, n.text.seq, n.text.current, n.body], ['page', 1, false, 'Hallo'])
  const after = (await s.pull()).cursor
  publishTexts(s.db)
  assert.equal((await s.pull()).cursor, after)
})

test('Frühere Fassungen: höchstens alle 10 Minuten, mit den richtigen Namen, 90 Tage, nur mit Zugriff', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const doc = start('Hallo')
  const write = async (who, add) => {
    const before = Y.encodeStateVector(doc)
    doc.getText('t').insert(doc.getText('t').length, add)
    const seq = (await s.node()).text?.seq ?? 0
    const update = seq ? b64(Y.encodeStateAsUpdate(doc, before)) : all(doc)
    const r = (await s.push(who, [{ id: 'page', body: read(doc), base: s.base, text: { seed: SEED, seq, update, sv: sv(doc) } }]))[1]
    assert.equal(r.results[0].text.current, true, JSON.stringify(r))
  }
  const list = async (who = anna) => (await s.call('GET', `/api/notebooks/${NB}/versions?node=page`, who))[1].versions
  await write(ben, ' Ben')
  await write(anna, ' Anna')
  assert.deepEqual((await list()).map((v) => v.authors), [['Anna']]) // der erste Text war von Anna
  s.db.prepare("UPDATE versions SET created_at = '2026-11-01T00:00:00.000Z'").run()
  await write(ben, ' noch mal')
  const now = await list()
  assert.deepEqual(now[0].authors, ['Ben', 'Anna'])
  const full = (await s.call('GET', `/api/notebooks/${NB}/version?id=${now[0].id}`, ben))[1]
  assert.equal(full.body, 'Hallo Ben Anna')
  await s.share('ben', null)
  for (const path of ['versions?node=page', `version?id=${now[0].id}`]) assert.equal((await s.call('GET', `/api/notebooks/${NB}/${path}`, ben))[1].code, 'no_access')
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/version?id=999`, anna))[0], 404)
  s.db.prepare("UPDATE versions SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(now[0].id)
  assert.equal(listVersions(s.db, NB, 'page').length, 1)
  cleanVersions(s.db)
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM versions').get().n, 1)
  assert.equal(keepVersion(s.db, NB, { id: 'leer', body: '', authors: '[]' }, ['Ben']), '["Ben"]')
})
