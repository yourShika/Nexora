// Geöffnete Seiten auf mehreren PCs gegen den echten Server, zusammen mit dem normalen Abgleich
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { person, startServer } from '../server/testing.js'
import * as Y from 'yjs'
import { parseBoxes, parseInk, serializeBoxes } from './free.js'
import { colorOf, openLive } from './livetext.js'
import { addBox, boxText, changeBoxes, changeInk, hideBox, listBoxes, listInk } from './teamfree.js'
import { createTeamSync } from './teamsync.js'
import { textStore } from './teamtext.js'
import { texts } from './testing.js'

const MIGRATIONS = new URL('../src-tauri/migrations/', import.meta.url)
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(check, text = '') {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await wait(50)
  }
  assert.fail(`Nicht eingetreten: ${text || check}`)
}

async function setup(t) {
  const NB = `nb-${crypto.randomUUID()}`
  const s = await startServer(t)
  const chef = person('chef', 'Chef')
  await s.call('GET', '/api/me', chef)
  await s.call('PUT', '/api/admin/settings/access', chef, { mode: 'entra', inviteDays: 7 })
  const open = []
  t.after(async () => {
    for (const l of open) await l.close()
  })

  const pc = async (who, name) => {
    const token = person(who, name)
    await s.call('GET', '/api/me', token)
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true })
    for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))
    db.exec("DELETE FROM nodes WHERE kind = 'page'; DELETE FROM nodes WHERE kind = 'section'; DELETE FROM nodes")
    const bind = (text, args) => Object.fromEntries(args.map((v, i) => [`$${i + 1}`, v]).filter(([k]) => new RegExp(`\\${k}(?!\\d)`).test(text)))
    const c = { who, name, db, offline: false, requests: [], infos: [], ends: [], saves: [] }
    c.sql = {
      select: async (text, args = []) => db.prepare(text).all(bind(text, args)).map((r) => ({ ...r })),
      execute: async (text, args = []) => ({ rowsAffected: Number(db.prepare(text).run(bind(text, args)).changes) }),
    }
    c.api = async (method, path, body) => {
      if (c.offline) throw Object.assign(new Error('offline'), { offline: true })
      c.requests.push({ path, body })
      const res = await fetch(s.base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
      const data = await res.json()
      if (c.offline) throw Object.assign(new Error('offline'), { offline: true })
      if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status, code: data.code })
      return data
    }
    c.team = createTeamSync({ quiet: 0, sql: c.sql, api: c.api, texts, files: { stat: async () => null } })
    c.sync = async () => {
      const r = await c.team.run()
      assert.deepEqual(r.problems, [])
      return r
    }
    c.body = (id = 'page') => db.prepare('SELECT body FROM nodes WHERE id = ?').get(id)?.body
    c.set = (body, id = 'page') => db.prepare('UPDATE nodes SET body = ? WHERE id = ?').run(body, id)
    c.add = (id, kind, parent, title, body = '') => db.prepare('INSERT INTO nodes (id, kind, parent_id, title, body) VALUES (?, ?, ?, ?, ?)').run(id, kind, parent, title, body)
    c.copies = () => db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE title LIKE '%Fassung von%'").get().n
    c.open = async (level = 'edit', node = 'page') => {
      const live = await openLive({
        sql: c.sql, api: c.api, texts, notebook: NB, node, level, retry: 150,
        onInfo: (i) => c.infos.push(i), onEnd: (r) => c.ends.push(r), onSave: (b) => c.saves.push(b),
      })
      if (!live) return live
      open.push(live)
      // Wie im Editor: Eingabe melden, dann ändern
      live.type = (change) => (live.typed(), texts.write(live.doc, change(texts.read(live.doc)), 'editor'))
      live.text = () => texts.read(live.doc)
      return live
    }
    c.store = () => textStore(c.sql).get(NB, 'page')
    return c
  }
  const anna = await pc('anna', 'Anna')
  anna.add(NB, 'notebook', null, 'Live')
  anna.add('page', 'page', NB, 'Seite', 'Erster Absatz.\n\nZweiter Absatz.')
  await anna.team.share(NB)
  await anna.sync()
  const ben = await pc('ben', 'Ben')
  const share = (subject, level) => anna.api('PUT', `/api/notebooks/${NB}/shares`, { kind: 'user', subject, level })
  await share('ben', 'edit')
  await ben.sync()
  // Alles gespeichert und abgeglichen: überall dasselbe, keine Kopien
  const settle = async (...pcs) => {
    for (const c of pcs) await Promise.all(open.map((l) => l.flush()))
    for (let i = 0; i < 4; i++) for (const c of pcs) await c.sync()
    for (const c of pcs) {
      assert.equal(c.body(), pcs[0].body())
      assert.equal(c.copies(), 0)
      assert.equal(await c.team.pending(NB), 0, `${c.name} hat noch etwas offen`)
    }
    return pcs[0].body()
  }
  return { ...s, NB, pc, anna, ben, share, settle, chef }
}

test('Zwei schreiben gleichzeitig: beide sehen es fast sofort, danach ist überall dasselbe gespeichert', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const [a, b] = [await anna.open(), await ben.open()]
  const began = Date.now()
  a.type((md) => md.replace('Erster', 'Annas erster'))
  b.type((md) => md.replace('Zweiter Absatz.', 'Zweiter Absatz von Ben.'))
  const want = 'Annas erster Absatz.\n\nZweiter Absatz von Ben.'
  await until(() => a.text() === want && b.text() === want, 'gleicher Text')
  assert.ok(Date.now() - began < 2000, `dauerte ${Date.now() - began} ms`)
  assert.equal(await settle(anna, ben), want)
  // Neu hinzugekommen und wieder weg: wer die Seite nicht offen hat, bekommt den Text mit dem normalen Abgleich
  await b.close()
  a.type((md) => `${md}\n\nOhne Ben`)
  await wait(1400) // gespeichert wird nach einer Sekunde Pause
  await anna.sync()
  await ben.sync()
  assert.ok(ben.body().endsWith('Ohne Ben'))
})

test('Nur ansehen: es wird nichts gesendet, gespeichert oder angezeigt, auch nicht die Ergänzung des Editors', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const [a, b] = [await anna.open(), await ben.open()]
  // Das macht der Editor beim Öffnen von selbst
  texts.write(a.doc, `${a.text()}\n\nvom Editor ergänzt`, 'editor')
  await wait(700)
  assert.ok(!anna.requests.some((r) => r.path.endsWith('/live') && (r.body.update || r.body.caret)))
  assert.equal(anna.body(), 'Erster Absatz.\n\nZweiter Absatz.')
  assert.equal(await anna.store(), null)
  assert.deepEqual(anna.infos.at(-1)?.writers ?? [], [])
  // Erst mit der ersten echten Eingabe geht beides raus
  a.type((md) => md.replace('Erster', '1.'))
  await until(() => b.text().startsWith('1. Absatz') && b.text().includes('vom Editor ergänzt'), 'Ergänzung bei Ben')
  await settle(anna, ben)
})

test('Schreibmarken: Name aus der Anmeldung, dieselbe Farbe, verschwinden beim Schließen; Lesende bleiben unsichtbar', async (t) => {
  const { anna, ben, share, pc } = await setup(t)
  const carla = await pc('carla', 'Carla')
  await share('carla', 'read')
  await carla.sync()
  const [a, b, c] = [await anna.open(), await ben.open(), await carla.open('read')]
  a.awareness.setLocalStateField('cursor', { anchor: { type: 'x' }, head: { type: 'x' } })
  a.type((md) => `${md}!`)
  await until(() => ben.infos.at(-1)?.writers.length === 1, 'Ben sieht Anna')
  assert.deepEqual(ben.infos.at(-1).writers, [{ user: 'anna', name: 'Anna', color: colorOf('anna') }])
  const marks = [...b.awareness.getStates()].filter(([id]) => id !== b.doc.clientID).map(([, s]) => [s.user.name, s.cursor.anchor.type])
  assert.deepEqual(marks, [['Anna', 'x']])
  await until(() => c.text().endsWith('!'), 'Carla liest mit')
  c.typed()
  c.awareness.setLocalStateField('cursor', { anchor: 1, head: 1 })
  await wait(400)
  assert.equal(anna.infos.at(-1)?.writers.length ?? 0, 0)
  assert.ok(!carla.requests.some((r) => r.path.endsWith('/live') && (r.body.update !== undefined || r.body.caret !== undefined)))
  assert.equal(carla.body(), 'Erster Absatz.\n\nZweiter Absatz.') // Lesende speichern nicht selbst
  await a.close()
  await until(() => ben.infos.at(-1).writers.length === 0, 'Annas Marke ist weg')
})

test('Ohne Verbindung weiterschreiben, auch über einen Neustart: danach ist beides da, nichts doppelt', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const a = await anna.open()
  let b = await ben.open()
  a.type((md) => md.replace('Erster', 'Online erster'))
  await until(() => b.text().startsWith('Online'), 'erst verbunden')
  ben.offline = true
  b.type((md) => md.replace('Zweiter', 'Offline zweiter'))
  a.type((md) => `${md}\n\nVon Anna`)
  await until(() => ben.infos.at(-1).offline, 'Ben ist offline')
  assert.deepEqual(ben.infos.at(-1).writers, []) // wer gerade schreibt, weiß er jetzt nicht
  await b.flush()
  await b.close()
  b = await ben.open()
  b.type((md) => `Oben von Ben\n\n${md}`)
  await wait(600)
  ben.offline = false
  const want = 'Oben von Ben\n\nOnline erster Absatz.\n\nOffline zweiter Absatz.\n\nVon Anna'
  await until(() => a.text() === want && b.text() === want, 'zusammengeführt')
  assert.equal(ben.infos.at(-1).offline, false)
  assert.equal(await settle(anna, ben), want)
})

test('Schreiben außerhalb des Editors (MCP) während die Seite offen ist: kommt genau einmal an', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const [a, b] = [await anna.open(), await ben.open()]
  a.type((md) => md.replace('Erster', 'Getippt erster'))
  await until(() => b.text().startsWith('Getippt'))
  await a.flush()
  anna.set(`${anna.body()}\n\nVon MCP`)
  a.type((md) => md.replace('Zweiter', 'Danach zweiter')) // gleichzeitig tippen
  await until(() => b.text().includes('Von MCP') && b.text().includes('Danach'), 'beides bei Ben')
  const want = 'Getippt erster Absatz.\n\nDanach zweiter Absatz.\n\nVon MCP'
  assert.equal(await settle(anna, ben), want)
  assert.deepEqual([a.text(), b.text()], [want, want])
  // Ohne offene Eingabe meldet es die App über absorb()
  ben.set(`${ben.body()}\n\nNoch einmal`)
  await b.absorb()
  await until(() => a.text().endsWith('Noch einmal'))
  assert.equal(a.text().split('Noch einmal').length, 2)
})

test('Abgleich und offene Seite schreiben durcheinander: nichts doppelt, nichts verloren', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const [a, b] = [await anna.open(), await ben.open()]
  for (let i = 0; i < 12; i++) {
    const [live, c] = i % 2 ? [b, ben] : [a, anna]
    live.type((md) => `${md}\n\nSatz ${i}.`)
    if (i % 3 === 0) c.team.run().catch(() => {}) // läuft nebenher, manchmal ohne Verbindung
    if (i % 4 === 0) anna.offline = !anna.offline
    await wait(60)
    if (i % 5 === 0) await (i % 2 ? anna : ben).team.run().catch(() => {})
  }
  anna.offline = false
  await until(() => a.text() === b.text() && a.text().includes('Satz 11.'), 'gleich')
  const text = await settle(anna, ben)
  for (let i = 0; i < 12; i++) assert.equal(text.split(`Satz ${i}.`).length, 2, `Satz ${i}\n${text}`)
})

test('Zwei Fenster am selben PC und zwei PCs derselben Person', async (t) => {
  const { anna, pc, settle } = await setup(t)
  const laptop = await pc('anna', 'Anna')
  await laptop.sync()
  const [one, two, three] = [await anna.open(), await anna.open(), await laptop.open()]
  one.type((md) => `Fenster eins\n\n${md}`)
  two.type((md) => `${md}\n\nFenster zwei`)
  three.type((md) => md.replace('Zweiter', 'Laptop zweiter'))
  const want = 'Fenster eins\n\nErster Absatz.\n\nLaptop zweiter Absatz.\n\nFenster zwei'
  await until(() => [one, two, three].every((l) => l.text() === want), 'alle drei gleich')
  assert.equal(await settle(anna, laptop), want)
})

test('Neue Seite sofort gemeinsam: auch bevor sie übertragen ist', async (t) => {
  const { anna, ben, NB } = await setup(t)
  anna.add('neu', 'page', NB, 'Neu')
  const a = await anna.open('edit', 'neu')
  a.type(() => 'Erster Satz')
  await wait(1400)
  await anna.sync()
  await ben.sync()
  assert.equal(ben.body('neu'), 'Erster Satz')
  const b = await ben.open('edit', 'neu')
  b.type((md) => `${md} und Ben`)
  await until(() => a.text() === 'Erster Satz und Ben', 'Anna sieht Ben')
  a.type((md) => `Anna: ${md}`)
  await until(() => b.text() === 'Anna: Erster Satz und Ben', 'Ben sieht Anna')
  assert.equal(anna.copies() + ben.copies(), 0)
})

test('Recht entzogen, nur noch Lesen, Seite wird frei oder verschwindet: die Verbindung endet mit dem passenden Grund', async (t) => {
  const { anna, ben, share, NB } = await setup(t)
  let b = await ben.open()
  await share('ben', 'read')
  b.type((md) => `${md} darf nicht`)
  await until(() => ben.ends.length === 1)
  assert.equal(ben.ends[0], 'level')
  const a = await anna.open()
  await wait(300)
  assert.ok(!a.text().includes('darf nicht'))
  b = await ben.open('read')
  await share('ben', null)
  a.type((md) => `${md} geheim`)
  await until(() => ben.ends.length === 2)
  assert.equal(ben.ends[1], 'access')
  assert.ok(!b.text().includes('geheim'))
  await a.close()
  anna.set('<!-- nexora:canvas -->\n')
  assert.equal(await anna.open(), undefined) // erst abgleichen
  anna.add('weg', 'page', NB, 'Weg', 'x')
  const w = await anna.open('edit', 'weg')
  anna.db.prepare("DELETE FROM nodes WHERE id = 'weg'").run()
  await w.absorb()
  assert.equal(anna.ends.at(-1), 'gone')
})

test('Was sich nicht verlustfrei gemeinsam bearbeiten lässt, bleibt beim einfachen Abgleich', async (t) => {
  const { anna, ben, NB } = await setup(t)
  const strange = { ...texts, seed: async () => { throw new Error('nicht verlustfrei') } }
  const live = await openLive({ sql: anna.sql, api: anna.api, texts: strange, notebook: NB, node: 'page', level: 'edit' })
  assert.equal(live, null)
  const plain = createTeamSync({ sql: anna.sql, api: anna.api, texts: strange, files: { stat: async () => null } })
  anna.set('Einfach geändert')
  assert.deepEqual((await plain.run()).problems, [])
  await ben.sync()
  assert.equal(ben.body(), 'Einfach geändert')
})

test('Freie Seite offen auf zwei PCs: Kästen, Text und Striche kommen sofort an, Löschen gegen Schreiben verliert nichts', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const stroke = (n) => ({ t: 'pen', c: 'text', w: 2, p: [[n, 0], [n, 10]] })
  anna.set(serializeBoxes([{ x: 0, y: 20, w: 400, md: 'Links' }, { x: 500, y: 20, w: 400, md: 'Rechts' }], [stroke(1)]))
  for (let i = 0; i < 3; i++) (await anna.sync(), await ben.sync())
  const [a, b] = [await anna.open(), await ben.open()]
  assert.ok(a.free && b.free)
  await wait(300)
  assert.equal(anna.requests.filter((r) => r.body?.update).length, 0) // nur geöffnet: nichts gesendet
  const write = (l, id, text) => {
    l.typed()
    const p = new Y.XmlElement('paragraph')
    p.insert(0, [new Y.XmlText(text)])
    boxText(l.doc, id).push([p])
  }
  const id = (l, text) => listBoxes(l.doc).find((x) => boxText(l.doc, x.id).toString().includes(text)).id
  const began = Date.now()
  write(a, id(a, 'Links'), 'von Anna')
  write(b, id(b, 'Links'), 'von Ben')
  b.typed()
  changeInk(b.doc, listInk(b.doc), [...listInk(b.doc), stroke(2)])
  const boxes = listBoxes(a.doc)
  changeBoxes(a.doc, boxes, boxes.map((x) => (x.x === 500 ? { ...x, x: 700 } : x)))
  // Ein neuer, noch leerer Kasten ist für andere unsichtbar, sein Text nicht
  a.typed()
  const fresh = addBox(a.doc, { x: 0, y: 900, w: 300 })
  await until(() => a.text() === b.text() && b.text().includes('von Anna') && parseInk(a.text()).length === 2 && b.text().includes('x=700'), 'gleicher Stand')
  assert.ok(Date.now() - began < 3000, `dauerte ${Date.now() - began} ms`)
  assert.equal(parseBoxes(b.text()).length, 2)
  write(a, fresh, 'Neuer Kasten')
  await until(() => b.text().includes('Neuer Kasten'))

  // Ohne Verbindung: Anna löscht den Kasten, in dem Ben gerade schreibt
  anna.offline = true
  ben.offline = true
  a.typed()
  hideBox(a.doc, id(a, 'Rechts'))
  write(b, id(b, 'Rechts'), 'Nachtrag')
  assert.ok(!a.text().includes('Rechts'))
  await Promise.all([a.flush(), b.flush()])
  anna.offline = false
  ben.offline = false
  await until(() => a.text() === b.text() && a.text().includes('Rechts') && a.text().includes('Nachtrag'), 'Kasten wieder da')
  const body = await settle(anna, ben)
  assert.deepEqual(parseBoxes(body).map((x) => x.x), [0, 700, 0])
})

test('Wird die Seite frei oder wieder normal, endet die offene Verbindung und beginnt danach neu', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const b = await ben.open()
  b.type((md) => `${md} Ben`)
  await b.flush()
  await settle(anna, ben)
  for (const [body, free] of [[serializeBoxes([{ x: 0, y: 20, w: 400, md: 'frei' }]), true], ['wieder normal', false]]) {
    const before = ben.ends.length
    if (before) await ben.open()
    anna.set(body)
    await settle(anna, ben)
    await until(() => ben.ends.length > before, 'Ende')
    assert.ok(['replaced', 'free', 'reload'].includes(ben.ends.at(-1)), ben.ends.at(-1))
    const again = await ben.open()
    assert.equal(again.free, free)
    again.type((md) => md.replace(free ? 'frei' : 'normal', 'neu'))
    await again.flush()
    await settle(anna, ben)
    assert.ok(anna.body().includes('neu'))
    await again.close()
  }
})

// Lässt genau nach dem Lesen der Seite etwas anderes dazwischenkommen, so wie es beim Tippen zufällig passiert
function between(c, action) {
  const { select } = c.sql
  let done = false
  c.sql.select = async (text, args) => {
    const rows = await select(text, args)
    if (!done && /\bbody\b/.test(text) && /\bnodes\b/.test(text) && rows.length) {
      done = true
      action()
      await wait(80)
    }
    return rows
  }
  return () => ((c.sql.select = select), done)
}

test('Wird genau während des Übernehmens gespeichert, geht nichts Getipptes verloren', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const a = await anna.open()
  a.type((md) => `${md}\n\nzuerst`)
  await a.flush()
  a.type((md) => `${md}\n\ngerade getippt`)
  const reset = between(anna, () => a.flush())
  await a.absorb()
  assert.ok(reset(), 'nichts kam dazwischen')
  assert.ok(a.text().includes('zuerst') && a.text().includes('gerade getippt'), a.text())
  const body = await settle(anna, ben)
  assert.ok(body.includes('zuerst') && body.includes('gerade getippt'), body)
})

test('Speichert ein zweites Fenster genau während des Übernehmens, nimmt das erste dessen Text nicht zurück', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const [one, two] = [await anna.open(), await anna.open()]
  two.type((md) => `${md}\n\nzuerst`)
  await two.flush()
  await until(() => one.text().includes('zuerst'))
  await Promise.all([one.flush(), two.flush()])
  two.type((md) => `${md}\n\ngerade getippt`)
  const reset = between(anna, () => two.flush())
  await one.absorb()
  assert.ok(reset(), 'nichts kam dazwischen')
  const body = await settle(anna, ben)
  assert.ok(body.includes('zuerst') && body.includes('gerade getippt'), body)
  assert.equal(body.split('gerade getippt').length, 2, body)
})

test('Eine Änderung von außen, die zwei Stellen zugleich übernehmen, steht nur einmal da', async (t) => {
  const { anna, ben, settle } = await setup(t)
  const a = await anna.open()
  a.type((md) => `${md} Anna`)
  await a.flush()
  anna.set(`${anna.body()}\n\nvon außen`)
  await Promise.all([a.absorb(), a.absorb(), a.flush()])
  const body = await settle(anna, ben)
  assert.equal(body.split('von außen').length, 2, body)
})

test('Beim Weitertippen wird selten gespeichert, in der Pause und beim Schließen aber sicher, die anderen sehen alles sofort', async (t) => {
  const { anna, ben } = await setup(t)
  const [a, b] = [await anna.open(), await ben.open()]
  a.type((md) => `${md} Start`)
  await a.flush()
  await wait(1300)
  let saves = 0
  const { execute } = anna.sql
  anna.sql.execute = (text, args) => ((saves += text.startsWith('INSERT INTO team_texts') ? 1 : 0), execute(text, args))
  for (let i = 0; i < 40; i++) {
    a.type((md) => `${md} w${i}`)
    await wait(100)
  }
  assert.ok(saves >= 1 && saves <= 2, `${saves} mal gespeichert`) // vorher alle 0,4 s
  await until(() => b.text().includes('w39'), 'Ben sieht alles')
  await until(() => anna.body().includes('w39'), 'nach der Pause gespeichert')
  a.type((md) => `${md} zuletzt`)
  await a.close()
  assert.ok(anna.body().endsWith('zuletzt'))
})

const frei = (md) => serializeBoxes([{ x: 0, y: 20, w: 400, md }])

test('Gerade umgewandelt: bis zum Abgleich noch kein gemeinsamer Text, danach wieder, in beide Richtungen', async (t) => {
  const { anna, ben, settle } = await setup(t)
  // Mit und ohne vorhandenen gemeinsamen Text
  for (const [body, type] of [[frei('Frei'), true], ['Normal', false], [frei('Wieder frei'), true]]) {
    anna.set(body)
    assert.equal(await anna.open(), undefined) // null hieße: geht bei dieser Seite nie
    await settle(anna, ben)
    const a = await anna.open()
    assert.equal(a.free, type)
    a.type((md) => md.replace(/(Frei|frei|Normal)/, '$1 weiter'))
    await a.close()
    await settle(anna, ben)
  }
})

test('Umwandeln legt nur dann eine Kopie daneben, wenn bei jemandem etwas nicht übertragen war', async (t) => {
  for (const unsent of [false, true]) {
    const { anna, ben } = await setup(t)
    const [a, b] = [await anna.open(), await ben.open()]
    b.type((md) => `${md} von Ben`)
    await until(() => a.text().includes('von Ben'))
    await b.flush()
    await until(async () => (await ben.store()).dirty === 0)
    // Bens Markdown ist noch nicht übertragen, sein Text aber schon
    if (unsent) {
      ben.offline = true
      b.type((md) => `${md} und noch mehr`)
      await b.flush()
    }
    await a.close()
    await anna.team.run({ all: true })
    anna.set(frei(anna.body()))
    await anna.sync()
    await b.close()
    ben.offline = false
    assert.equal((await ben.sync()).conflicts.length, unsent ? 1 : 0)
    await anna.sync()
    await ben.sync()
    assert.equal(ben.body(), anna.body())
    assert.ok(anna.body().startsWith('<!-- nexora:canvas -->'), 'bleibt umgewandelt')
    assert.equal(ben.copies(), unsent ? 1 : 0)
  }
})

test('Kommt zuerst der gemeinsame Text und das Markdown erst später, wird die Änderung trotzdem gemeldet', async (t) => {
  const { anna, ben } = await setup(t)
  const a = await anna.open()
  a.type((md) => `${md} Anna`)
  let report
  await until(async () => (report = await ben.sync()) && ben.body().includes('Anna'))
  assert.deepEqual([...report.texts], ['page'])
})
