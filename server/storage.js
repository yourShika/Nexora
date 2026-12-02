// Bilder und Anhänge der Team-Notizbücher: Platzbedarf und Aufräumen. Gelöscht wird nur von Hand, und nur, wenn der Admin
// genau die Zahlen bestätigt, die er gesehen hat. Auch dann bleibt alles, was eine aufbewahrte Sicherung noch nennt
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { audit, tx } from './db.js'
import { HttpError } from './errors.js'
import { dropFile } from './notebooks.js'
import { read } from './settings.js'

// Pfade, auf die Seiten verweisen. Genau wie filePaths in src/teamsync.js, sonst gälte Benutztes als ungenutzt
// (ein Test in src/speicher.test.js vergleicht beide)
export function usedPaths(body, cover) {
  const out = new Set()
  for (const m of `${body ?? ''}\n${cover ?? ''}`.matchAll(/bilder\/[0-9a-f-]{36}\.\w{3,4}\b/g)) out.add(m[0])
  for (const m of (body ?? '').matchAll(/\[\[datei:([0-9a-f-]{36}\/[^\]|\n]+)\|/g)) out.add(`anhaenge/${m[1]}`)
  return out
}

// Merkt sich je Datei, seit wann sie keine Seite mehr nutzt. Zählt auch Seiten im Papierkorb und frühere Fassungen
export function scanFiles(db, now = new Date()) {
  const used = new Set()
  const take = (nb, body, cover) => usedPaths(body, cover).forEach((p) => used.add(`${nb}\n${p}`))
  for (const n of db.prepare('SELECT notebook_id, body, cover FROM nodes WHERE gone = 0').iterate()) take(n.notebook_id, n.body, n.cover)
  for (const v of db.prepare('SELECT notebook_id, body FROM versions').iterate()) take(v.notebook_id, v.body)
  tx(db, () => {
    for (const f of db.prepare("SELECT notebook_id, path, unused_since FROM files WHERE hash <> ''").all()) {
      const on = used.has(`${f.notebook_id}\n${f.path}`)
      if (on === (f.unused_since === null)) continue
      db.prepare('UPDATE files SET unused_since = ? WHERE notebook_id = ? AND path = ?').run(on ? null : now.toISOString(), f.notebook_id, f.path)
    }
  })
}

export function startScans(db) {
  const run = () => {
    try {
      scanFiles(db)
    } catch (e) {
      console.error('Dateien nicht geprüft:', e.message)
    }
  }
  run()
  const timer = setInterval(run, 6 * 3600e3)
  return () => clearInterval(timer)
}

// Abgelegte Dateien: Prüfwert → Größe
function blobs(dir) {
  const out = new Map()
  if (!existsSync(dir)) return out
  for (const sub of readdirSync(dir).filter((d) => /^[0-9a-f]{2}$/.test(d))) {
    for (const name of readdirSync(join(dir, sub))) if (/^[0-9a-f]{64}$/.test(name)) out.set(name, statSync(join(dir, sub, name)).size)
  }
  return out
}

// Was die aufbewahrten Sicherungen nennen, auch die vor einem Datenbank-Update
function backedUp(dataDir) {
  const out = new Set()
  const dir = join(dataDir, 'backups')
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.db'))) {
    const b = new DatabaseSync(join(dir, f), { readOnly: true })
    try {
      // Sehr alte Stände haben noch keine Dateien
      if (b.prepare("SELECT 1 FROM sqlite_master WHERE name = 'files'").get()) for (const r of b.prepare('SELECT hash FROM files').iterate()) out.add(r.hash)
    } finally {
      b.close()
    }
  }
  return out
}

const sum = (map, keys) => [...keys].reduce((s, k) => s + (map.get(k) ?? 0), 0)

// Zahlen für die Oberfläche und die Liste dessen, was beim Löschen wegfällt
function plan(db, dataDir, now) {
  scanFiles(db, now)
  const days = read(db, 'files').unusedDays
  const cutoff = new Date(now - days * 864e5).toISOString()
  const rows = db.prepare("SELECT notebook_id, path, hash, unused_since FROM files WHERE hash <> ''").all()
  const expired = rows.filter((r) => r.unused_since && r.unused_since <= cutoff)
  const keep = new Set(rows.filter((r) => !expired.includes(r)).map((r) => r.hash))
  const live = blobs(join(dataDir, 'files'))
  const copies = blobs(join(dataDir, 'backups', 'files'))
  // Ungenutzt seit der Frist, dazu ersetzte Fassungen und Dateien beendeter Notizbücher: die nennt nichts mehr
  const gone = new Set([...live.keys()].filter((h) => !keep.has(h)))
  const kept = backedUp(dataDir)
  const spare = new Set([...copies.keys()].filter((h) => !keep.has(h) && !kept.has(h)))
  return {
    expired, gone, spare,
    report: {
      days,
      files: { count: live.size, bytes: sum(live, live.keys()) },
      copies: { count: copies.size, bytes: sum(copies, copies.keys()) },
      waiting: rows.filter((r) => r.unused_since && !expired.includes(r)).length,
      unused: { count: expired.length, files: gone.size, bytes: sum(live, gone) },
      spare: { count: spare.size, bytes: sum(copies, spare) },
    },
  }
}

export const fileReport = (db, dataDir, now = new Date()) => plan(db, dataDir, now).report

// Wie size() in web/ui.jsx
const shown = (bytes) => (bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`)

// confirmed: { unused, files, spare } genau wie zuletzt angezeigt. Sonst 409 mit den neuen Zahlen und nichts gelöscht
export function cleanFiles(db, dataDir, me, confirmed, now = new Date()) {
  const { expired, gone, spare, report } = plan(db, dataDir, now)
  const want = [report.unused.count, report.unused.files, report.spare.count]
  if (!want.some(Boolean)) return report
  if (JSON.stringify(want) !== JSON.stringify([confirmed?.unused, confirmed?.files, confirmed?.spare])) {
    throw new HttpError(409, 'Die Zahlen haben sich geändert. Bitte noch einmal prüfen.', { code: 'confirm_delete', report })
  }
  tx(db, () => {
    // Die PCs erfahren davon. Braucht einer die Datei doch noch und hat sie selbst, lädt er sie wieder hoch
    for (const f of expired) dropFile(db, f.notebook_id, f.path, f.hash)
    const what = [
      report.unused.files && `${report.unused.files} Dateien (${shown(report.unused.bytes)}) vom Server`,
      report.spare.count && `${report.spare.count} Kopien (${shown(report.spare.bytes)}) aus Sicherungen`,
    ].filter(Boolean).join(' und ')
    audit(db, me, 'files.clean', '', `${what} gelöscht. Davon seit über ${report.days} Tagen ungenutzt: ${report.unused.count}`)
  })
  for (const [dir, hashes] of [['files', gone], [join('backups', 'files'), spare]]) {
    for (const h of hashes) rmSync(join(dataDir, dir, h.slice(0, 2), h), { force: true })
  }
  return plan(db, dataDir, now).report
}
