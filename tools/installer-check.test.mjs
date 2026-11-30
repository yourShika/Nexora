import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { checkSignature } from './installer-check.mjs'

const b64 = (s) => Buffer.from(s).toString('base64')
const data = Buffer.from('Installer')
const name = 'Nexora_1.2.3_x64-setup.exe'

// Wie minisign: prehashed 'ED', dazu eine zweite Signatur über Signatur und Angaben
function setup() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = randomBytes(8)
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
  const pubkey = b64(`untrusted comment: x\n${Buffer.concat([Buffer.from('Ed'), id, raw]).toString('base64')}\n`)
  const make = ({ content = data, comment = `timestamp:1\tfile:${name}`, keyId = id, kind = 'ED' } = {}) => {
    const sig = sign(null, kind === 'ED' ? createHash('blake2b512').update(content).digest() : content, privateKey)
    const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey)
    return ['untrusted comment: x', Buffer.concat([Buffer.from(kind), keyId, sig]).toString('base64'), `trusted comment: ${comment}`, global.toString('base64'), ''].join('\n')
  }
  return { pubkey, make }
}

test('Gültige Signaturen, auch im alten Verfahren', () => {
  const { pubkey, make } = setup()
  for (const kind of ['ED', 'Ed']) checkSignature({ data, name, pubkey, signature: b64(make({ kind })) })
})

test('Abgelehnt: andere Datei, anderer Schlüssel, ältere Version, veränderte Angaben, Unsinn', () => {
  const { pubkey, make } = setup()
  const check = (signature, extra = {}) => () => checkSignature({ data, name, pubkey, signature: b64(signature), ...extra })
  assert.throws(check(make(), { data: Buffer.from('anders') }), /passt nicht/)
  assert.throws(check(setup().make()), /anderen Schlüssel/)
  assert.throws(check(make(), { pubkey: setup().pubkey }), /anderen Schlüssel/)
  assert.throws(check(make({ comment: 'timestamp:1\tfile:Nexora_1.2.2_x64-setup.exe' })), /anderen Datei/)
  assert.throws(check(make({ comment: 'timestamp:1\tfile:Nexora_1.2.2_x64-setup.exe' }).replace('1.2.2', '1.2.3')), /verändert/)
  assert.throws(check(make({ comment: `timestamp:1\tfile:x${name}` })), /anderen Datei/)
  for (const bad of ['', 'x', 'a\nb\nc\nd']) assert.throws(check(bad), /Format/)
})
