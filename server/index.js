// Start im Container: nur was vor dem ersten Start feststehen muss, kommt aus der Umgebung (.env).
// Alles andere stellen Admins in der Oberfläche ein
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createServer, openDb } from './app.js'
import { applyRestore, noteRestore, startBackups } from './backup.js'
import { cleanUploads } from './files.js'
import { stopWaiting } from './live.js'
import { noteError, startCleaning } from './logs.js'
import { publishTexts } from './notebooks.js'
import { startScans } from './storage.js'

const env = process.env
const stop = (message) => {
  console.error(`${message} (siehe server/README.md)`)
  process.exit(1)
}

const { NEXORA_TENANT_ID: tenant, NEXORA_CLIENT_ID: clientId } = env
if (!tenant || !clientId) stop('NEXORA_TENANT_ID und NEXORA_CLIENT_ID fehlen')

let publicUrl
if (env.NEXORA_PUBLIC_URL) {
  const url = URL.parse(env.NEXORA_PUBLIC_URL)
  const local = ['localhost', '127.0.0.1'].includes(url?.hostname)
  if (!url || !(url.protocol === 'https:' || (local && url.protocol === 'http:')) || url.pathname !== '/') stop('NEXORA_PUBLIC_URL muss eine https://-Adresse ohne Unterordner sein')
  publicUrl = url.origin
}

const adminIds = (env.NEXORA_ADMIN_IDS ?? '').split(/[\s,;]+/).filter(Boolean).map((id) => id.toLowerCase())
const guid = /^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/
if (!adminIds.every((id) => guid.test(id))) stop('NEXORA_ADMIN_IDS braucht Objekt-IDs aus Entra, keine Mailadressen')

const secretKey = env.NEXORA_SECRET_KEY || undefined
if (secretKey && secretKey.length < 32) stop('NEXORA_SECRET_KEY muss mindestens 32 Zeichen lang sein')

for (const [value, text] of [
  [publicUrl, 'NEXORA_PUBLIC_URL fehlt: es lassen sich keine Einladungen anlegen.'],
  [adminIds.length, 'NEXORA_ADMIN_IDS fehlt: ohne aktiven Administrator ist die Verwaltung nicht erreichbar.'],
  [secretKey, 'NEXORA_SECRET_KEY fehlt: ein SMTP-Passwort lässt sich nicht speichern.'],
]) if (!value) console.warn(`Hinweis: ${text}`)

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version
const authority = env.NEXORA_AUTHORITY || `https://login.microsoftonline.com/${tenant}`
const port = Number(env.PORT || 8080)
const dataDir = env.DATA_DIR || './data'
const publicDir = fileURLToPath(new URL('./public', import.meta.url))
const downloadDir = fileURLToPath(new URL('./download', import.meta.url))

// Im Web vorgemerktes Zurückspielen einer Sicherung: vor dem Öffnen tauschen
const restored = applyRestore(dataDir)
const db = openDb(dataDir)
noteRestore(db, restored)
cleanUploads(dataDir)
publishTexts(db)
const stopBackups = startBackups(db, dataDir)
const stopCleaning = startCleaning(db)
const stopScans = startScans(db)
// Nur festhalten: danach beendet sich der Server wie bisher, und Docker startet ihn neu
process.on('uncaughtExceptionMonitor', (e) => noteError(db, 'server', e, version))
const server = createServer({ tenant, clientId, authority, version, db, dataDir, publicUrl, adminIds, secretKey, publicDir, downloadDir, restart: () => shutdown() })
server.listen(port, () => console.log(`Nexora-Server ${version} auf Port ${port}`))

// Container beenden: laufende Anfragen abschließen, Datenbank sauber schließen. Auch nach dem Vormerken
// einer Sicherung, dann startet Docker den Server neu (restart: unless-stopped)
let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  stopBackups()
  stopCleaning()
  stopScans()
  server.close(() => {
    db.close()
    process.exit(0)
  })
  stopWaiting()
  server.closeIdleConnections()
  setTimeout(() => process.exit(0), 8000).unref()
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, shutdown)
