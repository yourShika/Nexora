// Prüft den Installer aus einem Release, bevor er ins Server-Image kommt: die Signatur muss zum Schlüssel des Updaters
// passen und der signierte Dateiname zur Version. So kann auch kein älterer, echt signierter Installer untergeschoben werden.
//   node tools/installer-check.mjs <Ordner mit .exe und latest.json> <Version>
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const text = (b64) => Buffer.from(b64, 'base64').toString('utf8')

// Format von minisign: Schlüssel und Signatur sind Textzeilen, hier noch einmal in Base64. Wirft, wenn etwas nicht stimmt
export function checkSignature({ data, signature, pubkey, name }) {
  const key = Buffer.from(text(pubkey).split('\n')[1], 'base64')
  const [, line, trusted, global] = text(signature).split(/\r?\n/)
  const sig = Buffer.from(line ?? '', 'base64')
  if (key.length !== 42 || sig.length !== 74 || !trusted?.startsWith('trusted comment: ')) throw new Error('Die Signatur hat ein unbekanntes Format')
  if (!key.subarray(2, 10).equals(sig.subarray(2, 10))) throw new Error('Die Signatur gehört zu einem anderen Schlüssel')
  const kind = sig.subarray(0, 2).toString()
  if (kind !== 'ED' && kind !== 'Ed') throw new Error('Die Signatur hat ein unbekanntes Verfahren')
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]), format: 'der', type: 'spki' })
  const signed = kind === 'ED' ? createHash('blake2b512').update(data).digest() : data
  if (!verify(null, signed, publicKey, sig.subarray(10))) throw new Error('Die Datei passt nicht zur Signatur')
  const comment = trusted.slice('trusted comment: '.length)
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(comment)]), publicKey, Buffer.from(global ?? '', 'base64'))) throw new Error('Die Angaben zur Signatur sind verändert')
  if (!comment.split('\t').includes(`file:${name}`)) throw new Error(`Die Signatur gehört zu einer anderen Datei (${comment})`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, version] = process.argv.slice(2)
  const name = `Nexora_${version}_x64-setup.exe`
  const latest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'))
  if (latest.version !== version) throw new Error(`latest.json ist für ${latest.version}, nicht für ${version}`)
  const { pubkey } = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).plugins.updater
  checkSignature({ data: readFileSync(join(dir, name)), signature: latest.platforms['windows-x86_64-nsis'].signature, pubkey, name })
  console.log(`${name}: Signatur und Version stimmen`)
}
