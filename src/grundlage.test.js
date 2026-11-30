import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkTarget } from './grundlage.js'
import { codec } from './testing.js'

const save = (md) => codec.serialize(codec.parse(md))

test('Speichern ändert nichts: formatierter Code und Links mit Leerzeichen, Klammern oder Titel', () => {
  for (const md of [
    '*`x`*', '**`x`**', '***`x`***', '~~`x`~~', '*a `x` b*', '[`x`](https://example.test)',
    '[Datei](<file:///C:/a_b/c d.txt>)', '[Datei](file:///C:/a_b/c%20d.txt)', '- **Pfad:** siehe [Ordner](<file:///H:/_x_y/a b/c>) hier',
    '[a](https://example.test/x_(y))', '[b](<https://example.test/x(y>)', '[c](https://example.test "Titel")', '[d](<a b> "Titel")',
  ]) assert.equal(save(md), md)
})

test('Link-Adressen: nur wo nötig in spitzen Klammern', () => {
  assert.equal(linkTarget('https://example.test/a_(b)'), 'https://example.test/a_(b)')
  assert.equal(linkTarget('C:/a b'), '<C:/a b>')
  assert.equal(linkTarget('x)('), '<x)(>')
  assert.equal(linkTarget('a<b> c'), '<a%3Cb%3E c>')
  assert.equal(linkTarget(''), '')
})
