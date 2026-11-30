// Geheimnisse in der Datenbank: AES-256-GCM, Schlüssel nur aus NEXORA_SECRET_KEY (liegt nicht in /data oder der Sicherung)
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const keyOf = (secret) => Buffer.from(hkdfSync('sha256', secret, 'nexora-server', 'settings', 32))

// name bindet den Wert an seinen Platz: ein Geheimnis lässt sich nicht unter anderem Namen einsetzen
export function encrypt(secret, name, text) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', keyOf(secret), iv).setAAD(Buffer.from(name))
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return ['v1', ...[iv, c.getAuthTag(), data].map((b) => b.toString('base64url'))].join('.')
}

export function decrypt(secret, name, value) {
  const [version, iv, tag, data] = value.split('.')
  if (version !== 'v1') throw new Error('Unbekanntes Format')
  const d = createDecipheriv('aes-256-gcm', keyOf(secret), Buffer.from(iv, 'base64url'), { authTagLength: 16 })
  d.setAAD(Buffer.from(name)).setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8')
}
