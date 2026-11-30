import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canShare, fromB64, toB64 } from './teamtext.js'
import { texts } from './testing.js'

const MD = '# Titel\n\nErster **Absatz** mit [Link](https://example.test).\n\n- eins\n- zwei\n\n- [ ] Aufgabe\n- [x] fertig\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```powershell\nGet-Service\nGet-Process\n```\n\nLetzter Absatz.'
// Zwei PCs ändern denselben Stand unabhängig, danach wird in beiden Reihenfolgen zusammengeführt
async function both(base, a, b) {
  const { state } = await texts.seed(base)
  const [x, y] = [texts.edit(state, a), texts.edit(state, b)]
  const one = texts.body(texts.merge(x, y))
  assert.equal(texts.body(texts.merge(y, x, y)), one)
  return one
}

test('Ausgangsstand ist auf jedem PC gleich, Unterschiede lassen sich einzeln übertragen', async () => {
  const [a, b] = [await texts.seed(MD), await texts.seed(MD)]
  assert.equal(a.seed, b.seed)
  assert.match(a.seed, /^[0-9a-f]{32}$/)
  assert.deepEqual(a.state, b.state)
  assert.notEqual((await texts.seed(`${MD}!`)).seed, a.seed)
  const next = texts.edit(a.state, `${MD}\n\nNeu`)
  assert.equal(texts.body(texts.merge(a.state, texts.diff(next, texts.sv(a.state)))), texts.body(next))
  assert.equal(texts.body(texts.edit(a.state, texts.body(a.state))), texts.body(a.state))
  assert.deepEqual(fromB64(toB64(next)), next)
})

test('Am selben Absatz: vorn, hinten, kurz und lang', async () => {
  assert.equal(await both('wieder normal', 'wieder normal, Anna', 'Ben: wieder normal'), 'Ben: wieder normal, Anna')
  assert.equal(await both('ab', 'abc', 'xab'), 'xabc')
  assert.equal(await both('Der Server startet neu.', 'Der alte Server startet neu.', 'Der Server startet jede Nacht neu.'), 'Der alte Server startet jede Nacht neu.')
})

test('Mehrere Stellen zugleich: ein gelöschter Nachbar nimmt nichts mit', async () => {
  const base = 'Erstens ein Absatz.\n\nZweitens etwas anderes.\n\nDrittens zum Schluss.'
  // A löscht den ersten Absatz und fügt hinten an, B löscht den zweiten
  assert.equal(await both(base, 'Zweitens etwas anderes.\n\nDrittens zum Schluss.\n\nNeu von A', 'Erstens ein Absatz.\n\nDrittens zum Schluss.'), 'Drittens zum Schluss.\n\nNeu von A')
  // Alles ersetzt gegen etwas angefügt
  const out = await both(base, 'Völlig neu geschrieben', `${base}\n\nAngefügt`)
  assert.ok(out.includes('Völlig neu geschrieben') && out.includes('Angefügt'), out)
  // Absatz gelöscht und gleichzeitig geändert: Löschen gilt, der Rest bleibt
  assert.equal(await both('eins zwei drei\n\nbleibt', 'eins zwei drei vier\n\nbleibt', 'bleibt'), 'bleibt')
})

test('Listen, Aufgaben, Tabelle und Codeblock: Änderungen an verschiedenen Stellen bleiben beide', async () => {
  const base = texts.body((await texts.seed(MD)).state)
  const out = await both(base,
    base.replace('- eins', '- eins\n- neu A').replace('- [ ] Aufgabe', '- [x] Aufgabe').replace('Get-Service', 'Get-Service -Name A').replace('| 1 ', '| 1A'),
    base.replace('- zwei', '- zwei B').replace('- [x] fertig', '- [x] fertig B').replace('Get-Process', 'Get-Process -Name B').replace('| 2 ', '| 2B'))
  for (const part of ['- neu A', '- zwei B', '- [x] Aufgabe', 'fertig B', '-Name A', '-Name B', '1A', '2B']) assert.equal(out.split(part).length, 2, `${part}\n${out}`)
})

test('Leere Seite, Leeren und Wiederfüllen', async () => {
  assert.equal(await both('', 'von A', 'von B').then((x) => x.split('\n\n').sort().join('|')), 'von A|von B')
  const { state } = await texts.seed('Inhalt')
  const empty = texts.edit(state, '')
  assert.equal(texts.body(empty).trim(), '')
  assert.equal(texts.body(texts.edit(empty, 'neu')), 'neu')
})

test('Gemeinsamer Text nur bei normalen, nicht riesigen Seiten und Listenpunkten', () => {
  assert.ok(canShare('page', '') && canShare('row', 'x'))
  assert.ok(!canShare('section', 'x') && !canShare('page', '<!-- nexora:canvas -->\n') && !canShare('page', 'x'.repeat(400_001)))
})
