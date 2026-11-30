import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runBackup } from './backup.js'
import { checkPath, holdPage, PULL } from './notebooks.js'
import { person, startServer, token } from './testing.js'

const chef = person('chef', 'Chef')
const anna = person('anna', 'Anna')
const ben = person('ben', 'Ben')
const it = token({ oid: 'gabi', name: 'Gabi', preferred_username: 'gabi@example.test', groups: ['Technik'] })
const NB = 'nb-1'

// Server mit offenem Zugang; Anna teilt ein Notizbuch mit Abschnitt, Seite und Liste
async function setup(t, cfg) {
  const s = await startServer(t, cfg)
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  for (const who of [anna, ben, it]) await s.call('GET', '/api/me', who)
  assert.equal((await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Runbooks' }))[0], 200)
  const push = async (who, body, id = NB) => s.call('POST', `/api/notebooks/${id}/changes`, who, { sync: 2, device: 'pc', ...body })
  const pull = async (who, since = '0', id = NB) => (await s.call('GET', `/api/notebooks/${id}/changes?since=${since}`, who))[1]
  const share = (subject, level, kind = 'user', who = anna) => s.call('PUT', `/api/notebooks/${NB}/shares`, who, { kind, subject, level })
  const [status, first] = await push(anna, { ops: [
    { id: NB, kind: 'notebook', set: { title: 'Runbooks' } },
    { id: 'sec', kind: 'section', set: { title: 'Server', parent_id: NB, sort: 1 } },
    { id: 'page', kind: 'page', set: { title: 'Neustart', parent_id: 'sec' }, body: 'Text eins' },
    { id: 'list', kind: 'database', set: { title: 'LOP', parent_id: NB, config: { nextNr: 1, fields: [{ id: 'nr' }] } } },
  ] })
  assert.equal(status, 200, JSON.stringify(first))
  const node = async (id, who = anna) => (await pull(who)).nodes.find((n) => n.id === id)
  return { ...s, push, pull, share, node, first }
}

test('Rechte: ohne Freigabe kein Zugriff, auch nicht für Server-Admins; Stufen und Gruppen', async (t) => {
  const s = await setup(t)
  const routes = [
    ['GET', `/api/notebooks/${NB}/changes`], ['POST', `/api/notebooks/${NB}/changes`], ['GET', `/api/notebooks/${NB}/shares`], ['PUT', `/api/notebooks/${NB}/shares`],
    ['PUT', `/api/notebooks/${NB}/owner`], ['DELETE', `/api/notebooks/${NB}`], ['POST', `/api/notebooks/${NB}/editing`],
    ['GET', `/api/notebooks/${NB}/files?path=bilder/11111111-1111-4111-8111-111111111111.png`], ['PUT', `/api/notebooks/${NB}/files?path=bilder/11111111-1111-4111-8111-111111111111.png`],
  ]
  for (const [method, path] of routes) {
    assert.equal((await s.call(method, path))[0], 401, `${method} ${path}`)
    for (const who of [ben, chef]) assert.equal((await s.call(method, path, who, { sync: 2, user: 'ben' }))[0], 403, `${method} ${path}`)
  }
  assert.equal((await s.call('GET', '/api/notebooks', ben))[1].notebooks.length, 0)

  await s.share('ben', 'read')
  assert.equal((await s.pull(ben)).level, 'read')
  assert.deepEqual((({ code }) => code)((await s.push(ben, { ops: [{ id: 'page', set: { title: 'x' } }] }))[1]), 'level')
  assert.equal((await s.call('PUT', `/api/notebooks/${NB}/shares`, ben, { kind: 'user', subject: 'ben', level: 'manage' }))[0], 403)
  await s.share('ben', 'edit')
  assert.equal((await s.push(ben, { ops: [{ id: 'page', set: { title: 'Neustart 2' } }] }))[0], 200)
  assert.equal((await s.node('page')).by, 'Ben')
  assert.equal((await s.share('gabi', 'read', 'user', ben))[0], 403) // Bearbeiten reicht nicht zum Freigeben

  // Gruppe aus dem Token; freigeben darf man nur eigene Gruppen
  assert.equal((await s.share('Technik', 'read', 'group'))[0], 400)
  assert.equal((await s.share('gabi', 'manage'))[0], 200)
  assert.equal((await s.share('Technik', 'edit', 'group', it))[0], 200)
  await s.share('gabi', null)
  assert.equal((await s.pull(it)).level, 'edit')
  const left = token({ oid: 'gabi', name: 'Gabi', preferred_username: 'gabi@example.test', groups: [] })
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/changes`, left))[1].code, 'no_access')

  // Gesperrte Konten kommen trotz Freigabe nicht mehr heran
  await s.call('PATCH', '/api/admin/users/ben', chef, { status: 'blocked' })
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/changes`, ben))[1].code, 'blocked')
})

test('Status unterscheidet unbekannt, beendet und entzogen; nur der Inhaber beendet', async (t) => {
  const s = await setup(t)
  const ask = async (who) => (await s.call('POST', '/api/notebooks/status', who, { known: [NB, 'fremd'] }))[1]
  const first = await ask(anna)
  assert.deepEqual([first.notebooks[0].isOwner, first.notebooks[0].owner, first.missing], [true, 'Anna', { fremd: 'unknown_notebook' }])
  assert.equal((await ask(ben)).serverId, first.serverId)
  assert.equal((await ask(ben)).missing[NB], 'no_access')
  await s.share('ben', 'manage')
  assert.equal((await s.call('DELETE', `/api/notebooks/${NB}`, ben))[0], 403)
  assert.equal((await s.call('POST', '/api/notebooks', ben, { id: NB, title: 'geklaut' }))[0], 409)
  assert.equal((await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Runbooks' }))[0], 200) // verlorene Antwort
  const { cursor } = await s.pull(anna)
  assert.equal((await s.call('DELETE', `/api/notebooks/${NB}`, anna))[0], 200)
  assert.equal((await ask(ben)).missing[NB], 'ended')
  assert.equal((await s.call('POST', '/api/notebooks', ben, { id: NB, title: 'geklaut' }))[0], 409)
  // Neu geteilt: leer, ohne alte Freigaben, und alte Stände passen nicht mehr
  assert.equal((await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Runbooks' }))[0], 200)
  const again = await s.pull(anna)
  assert.deepEqual([again.nodes, again.more], [[], false])
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/changes?since=${again.cursor}`, anna))[0], 200)
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/changes?since=${cursor}`, anna))[1].code, 'history_changed')
  assert.equal((await ask(ben)).missing[NB], 'no_access')
})

test('Übertragen: Inhaber oder Server-Admin, ohne Inhalte zu sehen', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const [, all] = await s.call('GET', '/api/admin/notebooks', chef)
  assert.deepEqual([all.notebooks[0].title, all.notebooks[0].owner.name, all.notebooks[0].shares[0].name], ['Runbooks', 'Anna', 'Ben'])
  assert.ok(!JSON.stringify(all).includes('Text eins'))
  assert.equal((await s.call('GET', '/api/admin/notebooks', anna))[0], 403)
  assert.equal((await s.call('PUT', `/api/admin/notebooks/${NB}/owner`, anna, { user: 'ben' }))[0], 403)
  assert.equal((await s.call('PUT', `/api/admin/notebooks/${NB}/owner`, chef, { user: 'niemand' }))[0], 400)
  assert.equal((await s.call('PUT', `/api/admin/notebooks/${NB}/owner`, chef, { user: 'ben' }))[0], 200)
  const [, d] = await s.call('GET', `/api/notebooks/${NB}/shares`, ben)
  assert.deepEqual([d.owner.id, d.isOwner, d.shares.map((x) => [x.subject, x.level])], ['ben', true, [['anna', 'manage']]])
  assert.equal((await s.call('GET', `/api/notebooks/${NB}/changes`, chef))[1].code, 'no_access')
  assert.equal((await s.call('PUT', `/api/notebooks/${NB}/owner`, anna, { user: 'anna' }))[0], 403)
  // Wer sich selbst das Recht nimmt, bekommt die Liste nicht mehr
  assert.deepEqual((await s.share('anna', null))[1], { id: NB, level: null, shares: null })
  const entries = (await s.call('GET', '/api/admin/audit?area=notebook', chef))[1].entries
  assert.deepEqual(entries.map((e) => e.action), ['notebook.share', 'notebook.owner', 'notebook.share', 'notebook.create'])
})

test('Felder: gleichzeitige Änderungen bleiben, null entfernt, Ungültiges ändert nichts', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  await s.push(anna, { ops: [{ id: 'r1', kind: 'row', set: { parent_id: 'list', title: 'Punkt', props: { status: 'offen', prio: 'hoch' } } }] })
  await s.push(anna, { ops: [{ id: 'r1', set: { props: { status: 'erledigt' } } }] })
  await s.push(ben, { ops: [{ id: 'r1', set: { title: 'Punkt B', props: { person: 'Ben', prio: null } } }] })
  const r = await s.node('r1')
  assert.deepEqual([r.title, r.props], ['Punkt B', { status: 'erledigt', person: 'Ben' }])
  const before = (await s.pull(anna)).cursor
  for (const op of [
    { id: 'r1', set: { favorite: 1 } }, { id: 'r1', set: { __proto__x: 1 } }, { id: 'r1', set: { sort: '1' } }, { id: 'r1', set: { locked: 2 } }, { id: 'r1', set: { props: [] } },
    { id: 'r1', kind: 'page' }, { id: 'neu', kind: 'notebook', set: {} }, { id: 'neu', set: { title: 'ohne Art' } }, { id: NB, set: { deleted_at: 'x' } }, { id: NB, set: { parent_id: 'sec' } },
    { id: NB, gone: true }, { id: '../x', kind: 'page' }, { id: 'r1', body: 5 }, { id: 'r1', body: 'x', base: 'y' }, null,
  ]) {
    // Der gültige erste Teil darf auch nicht hängen bleiben
    assert.equal((await s.push(anna, { ops: [{ id: 'sec', set: { title: 'halb' } }, op] }))[0], 400, JSON.stringify(op))
  }
  assert.equal((await s.push(anna, { ops: Array(501).fill({ id: 'r1', set: {} }) }))[0], 400)
  assert.equal((await s.pull(anna)).cursor, before)
  // "__proto__" als Schlüssel bleibt ein gewöhnlicher Wert
  const raw = await fetch(`${s.base}/api/notebooks/${NB}/changes`, { method: 'POST', headers: { authorization: `Bearer ${anna}`, 'content-type': 'application/json' }, body: '{"sync":2,"ops":[{"id":"r1","set":{"props":{"__proto__":{"admin":true}}}}]}' })
  assert.equal(raw.status, 200)
  assert.equal({}.admin, undefined)
})

test('Text: fremde Änderung ist ein Konflikt, eine verlorene Antwort nicht', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const base = (await s.node('page')).bodyRev
  const write = async (who, body, b, device) => (await s.push(who, { device, ops: [{ id: 'page', set: {}, body, base: b }] }))[1].results[0]
  const one = await write(anna, 'von Anna', base, 'pc-a')
  assert.ok(!one.conflict && one.bodyRev > base)
  const two = await write(ben, 'von Ben', base, 'pc-b')
  assert.deepEqual([two.conflict, two.bodyRev], [true, one.bodyRev])
  assert.equal((await s.node('page')).body, 'von Anna')
  assert.ok(!(await write(anna, 'von Anna, weiter', base, 'pc-a')).conflict) // Antwort ging verloren, inzwischen weitergetippt
  const now = (await s.node('page')).bodyRev
  assert.ok(!(await write(ben, 'von Anna, weiter', base, 'pc-b')).conflict) // gleicher Text
  assert.equal((await s.node('page')).bodyRev, now)
  assert.ok(!(await write(ben, 'von Ben', now, 'pc-b')).conflict)
  assert.equal((await write(anna, 'alt', now, 'pc-a')).conflict, true) // der frühere Schreibstand von Anna zählt nicht mehr
  // Andere Felder kommen trotz Textkonflikt an
  const mixed = (await s.push(anna, { device: 'pc-a', ops: [{ id: 'page', set: { title: 'Neu' }, body: 'alt', base }] }))[1].results[0]
  assert.equal(mixed.conflict, true)
  assert.deepEqual((({ title, body }) => [title, body])(await s.node('page')), ['Neu', 'von Ben'])
  // Nach einem Abgleich ohne Ausgangsstand (base fehlt) ebenso
  assert.equal((await s.push(anna, { device: 'neu', ops: [{ id: 'page', kind: 'page', set: {}, body: 'andere Fassung' }] }))[1].results[0].conflict, true)
})

test('LOP-Nummern: doppelt vergebene bekommen eine neue, die nächste Nummer sinkt nie', async (t) => {
  const s = await setup(t)
  const row = (id, nr) => ({ id, kind: 'row', set: { parent_id: 'list', props: { nr } } })
  const [, a] = await s.push(anna, { ops: [row('r1', 1), row('r2', 2)] })
  assert.ok(a.results.every((r) => !r.reset))
  assert.equal((await s.node('list')).config.nextNr, 3)
  const [, b] = await s.push(anna, { ops: [row('r3', 1), row('r4', 2), { id: 'list', set: { config: { nextNr: 2, view: 'kanban' } } }] })
  assert.deepEqual(b.results.map((r) => r.reset), [{ props: { nr: 3 } }, { props: { nr: 4 } }, { config: { nextNr: 5 } }])
  assert.deepEqual((({ nextNr, view }) => [nextNr, view])((await s.node('list')).config), [5, 'kanban'])
  assert.ok(!(await s.push(anna, { ops: [{ id: 'r1', set: { props: { nr: 1, status: 'x' } } }] }))[1].results[0].reset) // eigene Nummer bleibt
  assert.deepEqual((await s.pull(anna)).nodes.filter((n) => n.kind === 'row').map((n) => n.props.nr).sort(), [1, 2, 3, 4])
})

test('Baum: Kreise und fehlende Orte werden abgefangen, Schreiben holt Entferntes zurück', async (t) => {
  const s = await setup(t)
  await s.push(anna, { ops: [{ id: 'sub', kind: 'section', set: { parent_id: 'sec' } }] })
  assert.deepEqual((await s.push(anna, { ops: [{ id: 'sec', set: { parent_id: 'sub' } }] }))[1].results[0].reset, { parent_id: NB })
  assert.deepEqual((await s.push(anna, { ops: [{ id: 'sub', set: { parent_id: 'gibt-es-nicht' } }] }))[1].results[0].reset, { parent_id: 'sec' })
  assert.equal((await s.node('sec')).parent_id, NB)

  const { cursor } = await s.pull(anna)
  await s.push(anna, { ops: [{ id: 'page', gone: true }, { id: 'sub', gone: true }, { id: 'sec', gone: true }, { id: 'nie-da', gone: true }] })
  const delta = await s.pull(anna, cursor)
  assert.deepEqual(delta.nodes.map((n) => [n.id, n.gone, n.body]), [['page', true, undefined], ['sub', true, undefined], ['sec', true, undefined]])
  await s.push(anna, { ops: [{ id: 'neu', kind: 'page', set: { parent_id: 'sub', title: 'Darunter' } }] })
  const back = await s.pull(anna, delta.cursor)
  assert.deepEqual(back.nodes.map((n) => [n.id, !!n.gone]).sort(), [['neu', false], ['sec', false], ['sub', false]])
  assert.equal((await s.node('page')).gone, true)
})

test('Verlauf: fremde Kommentare entfernt nur, wer verwalten darf', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const c = (id, text) => ({ id, node_id: 'page', kind: 'comment', text, created_at: '2026-11-30T08:00:00.000Z' })
  await s.push(anna, { add: [c('k1', 'von Anna')] })
  await s.push(ben, { add: [c('k2', 'von Ben'), c('k1', 'von Anna')] }) // schon da: Name bleibt
  const seen = (await s.pull(ben)).activity
  assert.deepEqual(seen.map((a) => [a.id, a.author, a.mine]), [['k1', 'Anna', false], ['k2', 'Ben', true]])
  const [, r] = await s.push(ben, { remove: ['k1', 'k2', 'fehlt'] })
  assert.deepEqual(r.kept.map((a) => [a.id, a.author]), [['k1', 'Anna']])
  await s.push(ben, { add: [c('k2', 'von Ben')] })
  assert.equal((await s.push(anna, { remove: ['k2'] }))[1].kept.length, 0)
  assert.equal((await s.push(ben, { add: [{ ...c('k3', 'x'), node_id: 'fehlt' }] }))[0], 400)
  const last = (await s.pull(ben)).activity
  assert.deepEqual(last.map((a) => [a.id, !!a.gone]), [['k1', false], ['k2', true]])
})

test('Abruf in Teilen: nichts doppelt, nichts verloren', async (t) => {
  const s = await setup(t)
  const keep = { ...PULL }
  t.after(() => Object.assign(PULL, keep))
  await s.push(anna, {
    ops: Array.from({ length: 23 }, (_, i) => ({ id: `p${i}`, kind: 'page', set: { parent_id: 'sec' }, body: 'x'.repeat(i * 10) })),
    add: Array.from({ length: 17 }, (_, i) => ({ id: `a${i}`, node_id: `p${i}`, kind: 'change', text: `${i}`, created_at: '2026-11-30' })),
  })
  for (const limits of [{ rows: 5, bytes: 1e6 }, { rows: 100, bytes: 300 }, { rows: 1, bytes: 1 }]) {
    Object.assign(PULL, limits)
    const nodes = []
    const activity = []
    let page = { cursor: '0', more: true }
    for (let i = 0; page.more; i++) {
      assert.ok(i < 100, 'kommt nicht voran')
      page = await s.pull(anna, page.cursor)
      nodes.push(...page.nodes.map((n) => n.id))
      activity.push(...page.activity.map((a) => a.id))
    }
    assert.deepEqual([nodes.length, new Set(nodes).size, activity.length, new Set(activity).size], [27, 27, 17, 17], JSON.stringify(limits))
  }
})

test('Server aus älterer Sicherung: der neuere Stand der App wird erkannt', async (t) => {
  const s = await setup(t)
  const backup = runBackup(s.db, s.dataDir)
  await s.push(anna, { ops: [{ id: 'page', set: { title: 'nach der Sicherung' } }] })
  const { cursor } = await s.pull(anna)
  await s.close()
  for (const f of ['nexora-server.db', 'nexora-server.db-wal', 'nexora-server.db-shm']) rmSync(join(s.dataDir, f), { force: true })
  const { copyFileSync } = await import('node:fs')
  copyFileSync(join(s.dataDir, 'backups', backup.file), join(s.dataDir, 'nexora-server.db'))
  const again = await startServer(t, { dataDir: s.dataDir })
  const get = (since) => again.call('GET', `/api/notebooks/${NB}/changes?since=${since}`, anna)
  assert.equal((await get(cursor))[1].code, 'history_changed') // Nummer gibt es noch nicht wieder
  await again.call('POST', `/api/notebooks/${NB}/changes`, anna, { ops: [{ id: 'page', set: { title: 'anders' } }, { id: 'sec', set: { title: 'x' } }] })
  assert.equal((await get(cursor))[1].code, 'history_changed') // Nummer ist wieder da, gehört aber zu etwas anderem
  for (const wrong of ['abc', '-1', '1', '1.5.x', '999.x']) assert.ok([400, 409].includes((await get(wrong))[0]), wrong)
})

test('Dateien: Rechte, Pfade, Größe, gleichzeitige Änderung, Sicherung', async (t) => {
  const s = await setup(t, { maxFile: 1000 })
  await s.share('ben', 'read')
  const PNG = 'bilder/11111111-1111-4111-8111-111111111111.png'
  const DOC = 'anhaenge/22222222-2222-4222-8222-222222222222/Grüße & Plan (2).docx'
  const url = (path, extra = '') => `${s.base}/api/notebooks/${NB}/files?path=${encodeURIComponent(path)}${extra}`
  const put = async (who, path, data, extra) => fetch(url(path, extra), { method: 'PUT', headers: { authorization: `Bearer ${who}` }, body: data }).then(async (r) => [r.status, await r.json()])
  const get = (who, path) => fetch(url(path), { headers: { authorization: `Bearer ${who}` } })
  const sha = (text) => createHash('sha256').update(text).digest('hex')

  assert.equal((await put(ben, PNG, 'bild'))[1].code, 'level')
  assert.equal((await put(chef, PNG, 'bild'))[1].code, 'no_access')
  assert.deepEqual((await put(anna, PNG, 'bild'))[1], { path: PNG, hash: sha('bild'), size: 4 })
  assert.equal((await put(anna, DOC, 'Fassung 1'))[0], 200)
  const r = await get(ben, DOC)
  assert.deepEqual([r.status, await r.text(), r.headers.get('content-type'), r.headers.get('content-disposition')], [200, 'Fassung 1', 'application/octet-stream', 'attachment'])
  assert.equal((await get(chef, DOC)).status, 403)
  assert.equal((await get(ben, PNG.replace('1111.png', '1112.png'))).status, 404)
  assert.deepEqual((await s.pull(ben)).files.map((f) => f.path), [PNG, DOC])

  const [status, conflict] = await put(anna, DOC, 'Fassung 2', '&base=falsch')
  assert.deepEqual([status, conflict.code, conflict.hash], [409, 'file_changed', sha('Fassung 1')])
  assert.equal((await put(anna, DOC, 'Fassung 2', `&base=${sha('Fassung 1')}`))[0], 200)
  assert.equal((await put(anna, DOC, 'Fassung 2', '&base=egal'))[0], 200) // gleicher Inhalt, z. B. nach verlorener Antwort
  assert.equal(await (await get(ben, DOC)).text(), 'Fassung 2')

  assert.equal((await put(anna, PNG.replace('1111.png', '1113.png'), 'x'.repeat(1001)))[0], 413)
  const U = 'anhaenge/22222222-2222-4222-8222-222222222222/'
  for (const path of [
    '', null, 'bilder/../nexora-server.db', 'bilder/x.png', `${U}..`, `${U}a/b`, `${U}a\\b`, `${U}a:b`, `${U}CON`, `${U}nul.txt`, `${U}ende.`, `${U}ende `, `${U} vorn`, `${U}x\u0000`,
    `${U}${'x'.repeat(201)}`, PNG.replace('.png', '.html'), `/${PNG}`,
  ]) assert.throws(() => checkPath(path), /Ungültiger Dateipfad/, String(path))
  assert.equal((await put(anna, 'bilder/../../x', 'x'))[0], 400)

  assert.ok(!existsSync(join(s.dataDir, 'files', 'upload')) || !readdirSync(join(s.dataDir, 'files', 'upload')).length)
  assert.ok(runBackup(s.db, s.dataDir).ok && runBackup(s.db, s.dataDir).ok)
  for (const text of ['bild', 'Fassung 1', 'Fassung 2']) assert.ok(existsSync(join(s.dataDir, 'backups', 'files', sha(text).slice(0, 2), sha(text))), text)
})

test('„Wird bearbeitet von“: eine Person je Seite, läuft von selbst ab', async (t) => {
  const s = await setup(t)
  await s.share('ben', 'edit')
  const me = (id, name) => ({ id, name, groups: [] })
  const hold = (who, device, extra = {}, time = 1000) => holdPage(s.db, me(who, who), NB, { node: 'page', device, ...extra }, time).holder
  assert.equal(hold('anna', 'pc', { check: true }), null) // nur gefragt, nichts belegt
  assert.equal(hold('ben', 'b'), null)
  hold('ben', 'b', { release: true })
  assert.equal(hold('anna', 'pc'), null)
  assert.equal(hold('anna', 'pc'), null)
  assert.equal(hold('ben', 'b', { check: true }), 'anna')
  assert.equal(hold('ben', 'b'), 'anna')
  assert.equal(hold('anna', 'laptop'), 'anna') // auch der eigene zweite PC wartet
  assert.equal(hold('ben', 'b', { release: true }), null) // fremde Sperre bleibt
  assert.equal(hold('ben', 'b'), 'anna')
  assert.equal(hold('ben', 'b', {}, 1000 + 45_001), null)
  assert.equal(hold('anna', 'pc', {}, 1000 + 45_002), 'ben')
  assert.equal((await s.call('POST', `/api/notebooks/${NB}/editing`, ben, { node: 'page' }))[0], 400)
})
