import { test } from 'node:test'
import assert from 'node:assert/strict'
import { codeIn, compare, isNewer, likeness, question, visible } from './codecheck.js'

const ps = (code) => ({ lang: 'powershell', code })
const mia = (pos, seed = '') => ({ id: 'mia', name: 'Mia', seed, pos })
const seen = { nb: 'n', seed: 's', seq: 5, rev: 20 }
const C = ps('Restart-Service -Name Spooler')

test('Geprüfter Code fragt nie, derselbe Code in einer anderen Sprache schon', () => {
  assert.equal(question(C, { ok: [C] }, [mia(99)]), null)
  assert.equal(question(C, { ok: [C] }, null), null)
  assert.equal(question({ ...C, lang: 'python' }, { ok: [C], seen }, [mia(6, 's')]).before.lang, 'powershell')
})

test('Erster Lauf: nur wenn andere geschrieben haben oder es unbekannt ist', () => {
  assert.equal(question(C, null, []), null)
  assert.deepEqual(question(C, null, [mia(1), mia(2)]), { since: false, names: ['Mia'], unknown: false, before: null })
  assert.deepEqual(question(C, null, null), { since: false, names: [], unknown: true, before: null })
  assert.equal(question(C, null, [{ id: 'alt:', name: '', seed: '', pos: 1 }]).unknown, true)
  assert.equal(question(C, { unsure: true }, []).unknown, true) // der Server weiß es nach einer Sicherung nicht mehr
})

test('Geändert: nur wenn seitdem jemand anderes geschrieben hat', () => {
  const changed = ps('Restart-Service -Name Spooler -Force')
  const saved = { ok: [{ ...C, at: 'x' }], seen, pool: [] }
  assert.equal(question(changed, saved, [mia(5, 's'), mia(20)]), null) // war beim letzten Mal schon da
  assert.deepEqual(question(changed, saved, [mia(6, 's')]), { since: true, names: ['Mia'], unknown: false, before: { ...C, at: 'x' } })
  assert.equal(question(changed, saved, [mia(21)]).names[0], 'Mia')
  assert.equal(question(changed, saved, null).unknown, true)
  assert.equal(question(changed, { ...saved, seen: null }, [mia(1)]).since, false) // ohne Stand zählt jeder Beitrag
  assert.equal(question(changed, { ...saved, seen: null }, []), null)
})

test('Verglichen wird mit der neuesten von etwa gleich ähnlichen Fassungen, sonst mit der ähnlichsten', () => {
  const ask = (code, ...ok) => question(ps(code), { ok: ok.map(ps), seen }, [mia(6, 's')]).before?.code
  assert.equal(ask('Write-Output drei; Write-Output Ende', 'Write-Output zwei von Mia; Write-Output Ende', 'Write-Output eins; Write-Output Ende'), 'Write-Output zwei von Mia; Write-Output Ende')
  assert.equal(ask('Start-Service X -Force', 'Stop-Service X', 'Start-Service X'), 'Start-Service X')
  assert.equal(ask('Get-Date', 'Remove-Item x'), undefined)
  assert.equal(ask('Write-Output "Test {{Text}}"', 'Write-Output "A"; Write-Output "Ende"'), undefined) // nur der Befehl ist gleich: neuer Code
})

test('Was sich nicht vergleichen lässt, gilt als neu', () => {
  assert.ok(isNewer(mia(1, 'anderer-text'), seen))
  assert.ok(isNewer(mia(1), null))
  for (const pos of [undefined, null, '3', NaN, 1.5]) assert.ok(isNewer(mia(pos), seen))
  assert.ok(!isNewer(mia(20), seen) && !isNewer(mia(5, 's'), seen))
})

test('Ungeprüfter Code, der schon da war, bleibt ungeprüft, auch fast gleicher und leicht geänderter', () => {
  const trap = ps('Restart-Service -Name Spooler -Verbose')
  const saved = { ok: [C], seen, pool: [trap] }
  const old = [mia(3, 's')]
  assert.deepEqual(question(trap, saved, old), { since: false, names: ['Mia'], unknown: false, before: null })
  assert.ok(question(ps('Restart-Service -Name Spooler -Verbose -Force'), saved, old))
  assert.ok(question({ ...trap, lang: 'python' }, saved, old)) // nur die Sprache umgestellt
  assert.ok(question(ps('%%%'), { ok: [C], seen, pool: [ps('%%%')] }, old)) // ohne Wörter zählt nur der genaue Text
  assert.equal(question(ps('Get-Date'), saved, old), null) // eigener neuer Code
  assert.equal(question(trap, saved, []), null) // nur ich habe hier je geschrieben
})

test('Ähnlichkeit zählt gemeinsame Wörter', () => {
  assert.equal(likeness('a b', 'B a'), 1)
  assert.equal(likeness('', 'a'), 0)
  assert.equal(likeness('a a a', 'a'), 0.5)
})

test('Unsichtbare und umkehrende Zeichen werden sichtbar, normale bleiben', () => {
  const plain = 'if ($ä -eq "ß") {\t"日本 – 👍" }'
  assert.equal(visible(plain), plain)
  for (const n of [0x202e, 0x200b, 0x2066, 0xfeff, 0xad, 0x0d, 0x1b, 0x2028, 0xe0041, 0x3164]) {
    assert.equal(visible(`a${String.fromCodePoint(n)}b`), `a[U+${n.toString(16).toUpperCase().padStart(4, '0')}]b`)
  }
  assert.deepEqual(compare(ps('a\nb'), 'a\nc' + String.fromCharCode(0x200b)).map((d) => [d.type, d.text]), [['same', 'a'], ['del', 'b'], ['add', 'c[U+200B]']])
  assert.deepEqual(compare(null, 'a\nb').map((d) => d.text), ['a', 'b'])
})

test('Codeblöcke aus dem Editor, auch verschachtelt und leer', () => {
  const block = (language, text) => ({ type: 'codeBlock', attrs: { language }, ...(text && { content: [{ type: 'text', text }] }) })
  assert.deepEqual(codeIn({ type: 'doc', content: [block('python', 'x'), { type: 'bulletList', content: [{ type: 'listItem', content: [block(null, 'y')] }] }, block('dos'), { type: 'paragraph', content: [{ type: 'text', text: 'z' }] }] }), [
    { lang: 'python', code: 'x' }, { lang: 'plaintext', code: 'y' }, { lang: 'dos', code: '' },
  ])
})
