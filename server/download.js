// Installer der Desktop-App zum Herunterladen. Er kommt beim Release geprüft ins Image (tools/installer-check.mjs) und wird
// unverändert ausgeliefert. Die Adresse dieses Servers steht nur im Dateinamen: beim Installieren merkt sich
// src-tauri/windows/hooks.nsh den Namen, und die App liest die Adresse daraus (preset in team.rs)
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HttpError } from './errors.js'

// Ein Port steht als _p8443 dahinter, ein Doppelpunkt ist in Dateinamen nicht erlaubt. Die Adresse kommt nur aus
// NEXORA_PUBLIC_URL, nie aus der Anfrage. Passt sie nicht in einen Dateinamen (z. B. IPv6), gibt es keine Voreinstellung
export function installerName(publicUrl) {
  const url = publicUrl ? URL.parse(publicUrl) : null
  const ok = url?.protocol === 'https:' && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(url.hostname) && url.hostname.length <= 200
  return ok ? `Nexora-Setup--${url.hostname}${url.port ? `_p${url.port}` : ''}.exe` : 'Nexora-Setup.exe'
}

// Ohne Installer (selbst gebautes Image) zeigt die Seite den Weg zu GitHub
export function appDownload(dir, publicUrl) {
  let file = null
  try {
    file = readdirSync(dir).find((f) => /^Nexora_\d+\.\d+\.\d+_x64-setup\.exe$/.test(f)) ?? null
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const data = file && readFileSync(join(dir, file))
  const name = installerName(publicUrl)
  const installer = data ? { version: file.split('_')[1], size: data.length, sha256: createHash('sha256').update(data).digest('hex'), name, preset: name.includes('--') } : null
  return {
    info: () => ({ installer, server: publicUrl ?? null }),
    send(res) {
      if (!data) throw new HttpError(404, 'Auf diesem Server liegt kein Installer.', { code: 'no_installer' })
      res.writeHead(200, {
        'content-type': 'application/vnd.microsoft.portable-executable',
        'content-disposition': `attachment; filename="${name}"`,
        'content-length': data.length,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      })
      res.end(data)
    },
  }
}
