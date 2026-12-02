import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runBackup } from './backup.js'
import { scanFiles } from './storage.js'
import { person, startServer } from './testing.js'

const chef = person('chef', 'Chef')
const anna = person('anna', 'Anna')
const NB = 'nb-s'
const IMG = (n) => `bilder/${String(n).repeat(8)}-1111-4111-8111-111111111111.png`
const DOC = 'anhaenge/22222222-2222-4222-8222-222222222222/Plan (2).pdf'
const sha = (text) => createHash('sha256').update(text).digest('hex')
const DAY = 864e5

async function setup(t) {
  const s = await startServer(t)
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  await s.call('GET', '/api/me', anna)
  await s.call('POST', '/api/notebooks', anna, { id: NB, title: 'Bilder' })
  const push = (ops) => s.call('POST', `/api/notebooks/${NB}/changes`, anna, { sync: 3, device: 'pc', ops })
  const url = (path, extra = '') => `${s.base}/api/notebooks/${NB}/files?path=${encodeURIComponent(path)}${extra}`
  const put = (path, data, extra) => fetch(url(path, extra), { method: 'PUT', headers: { authorization: `Bearer ${anna}` }, body: data }).then(async (r) => [r.status, await r.json()])
  const get = (path) => fetch(url(path), { headers: { authorization: `Bearer ${anna}` } })
  const report = async () => (await s.call('GET', '/api/admin/settings', chef))[1].fileReport
  const clean = (confirmed) => s.call('POST', '/api/admin/files/clean', chef, { confirmed })
  const blob = (text, dir = 'files') => existsSync(join(s.dataDir, dir, sha(text).slice(0, 2), sha(text)))
  // Die Zeit vorstellen: was seit dem Prüfen ungenutzt ist, gilt dann als so lange ungenutzt
  const age = (days) => s.db.prepare('UPDATE files SET unused_since = ? WHERE unused_since IS NOT NULL').run(new Date(Date.now() - days * DAY).toISOString())
  const pull = async () => (await s.call('GET', `/api/notebooks/${NB}/changes?since=0`, anna))[1]
  await push([
    { id: NB, kind: 'notebook', set: { title: 'Bilder' } },
    { id: 'p1', kind: 'page', set: { title: 'Seite', parent_id: NB }, body: `![](${IMG(1)})\n\n[[datei:${DOC.slice(9)}|7]]` },
    { id: 'p2', kind: 'page', set: { title: 'Titelbild', parent_id: NB, cover: IMG(2) }, body: '' },
  ])
  for (const [path, text] of [[IMG(1), 'eins'], [DOC, 'plan'], [IMG(2), 'zwei'], [IMG(3), 'drei']]) assert.equal((await put(path, text))[0], 200)
  return { ...s, push, put, get, report, clean, blob, age, pull }
}

test('Dateien aufräumen: Ablauf mit Frist, Bestätigung, PCs und Sicherungen', async (t) => {
  const s = await setup(t)
  let r = await s.report()
  assert.deepEqual([r.days, r.files.count, r.waiting, r.unused, r.spare], [90, 4, 1, { count: 0, files: 0, bytes: 0 }, { count: 0, bytes: 0 }]) // nur Bild 3 nutzt keine Seite
  assert.equal((await s.clean({}))[0], 200) // nichts zu tun, nichts gefragt

  // Eine Sicherung kennt alle vier. Danach: Titelbild entfernt, Seite 1 im Papierkorb (zählt weiter als benutzt), Anhang ersetzt
  assert.ok(runBackup(s.db, s.dataDir).ok)
  await s.push([{ id: 'p1', set: { deleted_at: '2026-12-02T10:00:00Z' } }, { id: 'p2', set: { cover: null } }])
  assert.equal((await s.put(DOC, 'plan neu', `&base=${sha('plan')}`))[0], 200)
  r = await s.report()
  assert.deepEqual([r.waiting, r.unused.count], [2, 0]) // Bild 2 und 3: Frist läuft
  assert.deepEqual([r.unused.files, r.unused.bytes], [1, 4]) // die alte Fassung des Anhangs nennt nichts mehr: gleich löschbar

  s.age(91)
  r = await s.report()
  assert.deepEqual([r.waiting, r.unused.count, r.unused.files, r.unused.bytes, r.spare.count], [0, 2, 3, 12, 0]) // alles kennt noch die Sicherung
  const shown = { unused: 2, files: 3, spare: 0 }

  // Falsche oder alte Zahlen: nichts gelöscht, die neuen Zahlen kommen mit
  const [status, wrong] = await s.clean({ ...shown, files: 2 })
  assert.deepEqual([status, wrong.code, wrong.report.unused.files], [409, 'confirm_delete', 3])
  assert.ok(s.blob('zwei') && s.blob('drei') && s.blob('plan'))
  // Mitglieder dürfen nicht
  assert.equal((await s.call('POST', '/api/admin/files/clean', anna, { confirmed: shown }))[0], 403)

  const before = (await s.pull()).cursor
  const [ok, after] = await s.clean(shown)
  assert.equal(ok, 200)
  assert.deepEqual([after.fileReport.unused.files, after.fileReport.files.count], [0, 2])
  assert.ok(!s.blob('zwei') && !s.blob('drei') && !s.blob('plan') && s.blob('eins') && s.blob('plan neu'))
  // Die Sicherung behält ihre Kopien, sie lässt sich weiter vollständig zurückspielen
  assert.ok(s.blob('zwei', 'backups/files') && s.blob('plan', 'backups/files'))
  const audit = s.db.prepare("SELECT detail FROM audit WHERE action = 'files.clean'").get()
  assert.equal(audit.detail, '3 Dateien (1 KB) vom Server gelöscht. Davon seit über 90 Tagen ungenutzt: 2')

  // Die PCs erfahren davon: leerer Prüfwert. Herunterladen geht nicht mehr, und es liefert nie den Ordner
  const changed = (await s.call('GET', `/api/notebooks/${NB}/changes?since=${before}`, anna))[1].files
  assert.deepEqual(changed.map((f) => [f.path, f.hash]).sort(), [[IMG(2), ''], [IMG(3), '']])
  const gone = await s.get(IMG(2))
  assert.deepEqual([gone.status, (await gone.json()).code], [404, 'file_missing'])
  // Ein PC, der das Bild noch nutzt und hat, lädt es wieder hoch (wie teamsync.js: base ist der leere Prüfwert)
  await s.push([{ id: 'p2', set: { cover: IMG(2) } }])
  assert.equal((await s.put(IMG(2), 'zwei', '&base='))[0], 200)
  assert.equal(await (await s.get(IMG(2))).text(), 'zwei')
  assert.ok(s.blob('zwei'))

  // Sind die Sicherungen weg, die die Kopien nannten, sind auch die Kopien löschbar. Bild 2 bleibt: es ist wieder benutzt
  for (const f of readdirSync(join(s.dataDir, 'backups')).filter((x) => x.endsWith('.db'))) rmSync(join(s.dataDir, 'backups', f))
  r = await s.report()
  assert.deepEqual([r.unused.files, r.spare.count, r.spare.bytes], [0, 2, 'drei'.length + 'plan'.length])
  assert.equal((await s.clean({ unused: 0, files: 0, spare: 2 }))[0], 200)
  assert.ok(!s.blob('drei', 'backups/files') && !s.blob('plan', 'backups/files') && s.blob('zwei', 'backups/files') && s.blob('eins', 'backups/files'))
})

test('Frist: einstellbar von 7 bis 3650 Tagen, gilt sofort, steht im Protokoll', async (t) => {
  const s = await setup(t)
  for (const bad of [6, 3651, '90', null]) assert.equal((await s.call('PUT', '/api/admin/settings/files', chef, { unusedDays: bad }))[0], 400, String(bad))
  scanFiles(s.db) // erst jetzt gilt Bild 3 als ungenutzt
  s.age(10)
  assert.equal((await s.report()).unused.count, 0)
  const [status, data] = await s.call('PUT', '/api/admin/settings/files', chef, { unusedDays: 7 })
  assert.deepEqual([status, data.files.unusedDays, data.fileReport.unused.count, data.fileReport.days], [200, 7, 1, 7])
  assert.equal(s.db.prepare("SELECT detail FROM audit WHERE action = 'settings.files'").get().detail, 'Geändert: Frist für ungenutzte Dateien')
  // Wird die Datei wieder genutzt, beginnt die Frist später von vorn
  await s.push([{ id: 'p2', set: { cover: IMG(3) } }])
  assert.equal((await s.report()).unused.count, 0)
  assert.equal(s.db.prepare('SELECT unused_since FROM files WHERE path = ?').get(IMG(3)).unused_since, null)
  // Nennt eine frühere Fassung der Seite die Datei, gilt sie als benutzt. Seit dem Wechsel des Titelbilds ist Bild 2 ungenutzt
  s.age(30)
  assert.equal((await s.report()).unused.count, 1)
  s.db.prepare("INSERT INTO versions (notebook_id, node_id, title, body, created_at) VALUES (?, 'p1', 'alt', ?, '')").run(NB, `![](${IMG(2)})`)
  assert.equal((await s.report()).unused.count, 0)
  s.db.exec('DELETE FROM versions')
  // Übersicht: Größen und ein Hinweis, wenn sich etwas löschen lässt
  await s.push([{ id: 'p2', set: { cover: null } }])
  scanFiles(s.db)
  s.age(8)
  const [, o] = await s.call('GET', '/api/admin/overview', chef)
  assert.equal(o.storage.files, 'eins'.length + 'plan'.length + 'zwei'.length + 'drei'.length)
  assert.ok(o.hints.some((h) => h.text === 'Ungenutzte Bilder und Anhänge lassen sich löschen.' && h.page === '/einstellungen'))
})
