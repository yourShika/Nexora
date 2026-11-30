// Bilder und Anhänge der Team-Notizbücher in <Daten>/files, benannt nach ihrem SHA-256.
// Der Name kommt nie aus der Anfrage; wer was lesen darf, prüft notebooks.js.
// shortcut: nicht mehr benutzte Dateien bleiben liegen, Aufräumen lohnt erst bei knappem Speicherplatz
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HttpError } from './errors.js'

export const MAX_FILE = 200 * 1024 * 1024 // wie in der Desktop-App

const place = (dir, hash) => join(dir, hash.slice(0, 2), hash)

// Beim Start: Reste abgebrochener Uploads
export function cleanUploads(dataDir) {
  rmSync(join(dataDir, 'files', 'upload'), { recursive: true, force: true })
}

// Liest die Anfrage in eine Zwischendatei; erst vollständig und geprüft kommt sie an ihren Platz
export async function receive(dataDir, req, max = MAX_FILE) {
  const tooBig = () => new HttpError(413, 'Die Datei ist größer als 200 MB.')
  if (Number(req.headers['content-length'] ?? 0) > max) throw tooBig()
  const dir = join(dataDir, 'files')
  const part = join(dir, 'upload', randomUUID())
  mkdirSync(dirname(part), { recursive: true })
  const digest = createHash('sha256')
  let size = 0
  try {
    await pipeline(req, new Transform({
      transform(chunk, _, next) {
        size += chunk.length
        if (size > max) return next(tooBig())
        digest.update(chunk)
        next(null, chunk)
      },
    }), createWriteStream(part, { flags: 'wx' }))
    const hash = digest.digest('hex')
    const target = place(dir, hash)
    mkdirSync(dirname(target), { recursive: true })
    if (!existsSync(target)) renameSync(part, target)
    return { hash, size }
  } finally {
    rmSync(part, { force: true })
  }
}

export async function sendFile(dataDir, res, { hash, size }) {
  const file = place(join(dataDir, 'files'), hash)
  if (!existsSync(file)) throw new HttpError(404, 'Die Datei fehlt auf dem Server.', { code: 'file_missing' })
  // Nie im Browser anzeigen: Anhänge und SVG sind fremder Inhalt
  res.writeHead(200, {
    'content-type': 'application/octet-stream', 'content-length': size, 'content-disposition': 'attachment', 'x-file-hash': hash,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
  })
  await pipeline(createReadStream(file), res)
}

// Für die Sicherung: neue Dateien in backups/files übernehmen. Sie ändern sich nie, ein Verweis (Hardlink) genügt;
// geht das auf dem Volume nicht, wird kopiert. Halb kopierte Dateien bekommen nie ihren richtigen Namen
export function backupFiles(dataDir) {
  const from = join(dataDir, 'files')
  const to = join(dataDir, 'backups', 'files')
  if (!existsSync(from)) return
  for (const sub of readdirSync(from).filter((d) => /^[0-9a-f]{2}$/.test(d))) {
    mkdirSync(join(to, sub), { recursive: true })
    const have = new Set(readdirSync(join(to, sub)))
    for (const name of readdirSync(join(from, sub))) {
      if (have.has(name)) continue
      const target = join(to, sub, name)
      try {
        linkSync(join(from, sub, name), target)
      } catch {
        copyFileSync(join(from, sub, name), `${target}.tmp`)
        renameSync(`${target}.tmp`, target)
      }
    }
  }
}
