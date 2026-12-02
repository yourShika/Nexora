import { test } from 'node:test'
import assert from 'node:assert/strict'
import { usedPaths } from '../server/storage.js'
import { filePaths } from './teamsync.js'

// Der Server darf nichts für ungenutzt halten, was die App als benutzt hochlädt
test('Server und App erkennen dieselben Bilder und Anhänge', () => {
  const U = '0a1b2c3d-1111-4111-8111-111111111111'
  const rows = [
    { body: `![](bilder/${U}.png) und ![x|300](bilder/${U}.jpeg)\n[[datei:${U}/Plan (2).pdf|12]] [[datei:${U}/a b.docx|1]]`, cover: `bilder/${U}.webp` },
    { body: `<!-- box x=0 y=20 w=300 -->\n![](bilder/${U}.gif)\n[[datei:${U}/kaputt]] bilder/zu-kurz.png`, cover: null },
    { body: '', cover: null },
  ]
  for (const r of rows) assert.deepEqual([...usedPaths(r.body, r.cover)].sort(), [...filePaths([r])].sort())
  assert.equal(usedPaths(rows[0].body, rows[0].cover).size, 5)
})
