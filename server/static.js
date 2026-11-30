// Weboberfläche aus server/public (vom Bau erzeugt). Alle Dateien liegen im Speicher:
// ein Pfad aus der Anfrage wird so nie auf der Platte gesucht
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
}

function load(dir) {
  const files = new Map()
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const file = join(d, name)
      if (statSync(file).isDirectory()) walk(file)
      else files.set(`/${relative(dir, file).split(sep).join('/')}`, readFileSync(file))
    }
  }
  try {
    walk(dir)
  } catch (e) {
    if (e.code !== 'ENOENT') throw e // ohne gebaute Oberfläche läuft nur die API
  }
  return files
}

export function staticFiles(dir, authority) {
  const files = load(dir)
  const headers = {
    // Das Anmelde-Token liegt im Browser: nur eigene Skripte, keine Einbettung, Verbindungen nur hierher und zur Anmeldung
    'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self' ${new URL(authority).origin}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  }
  // true, wenn beantwortet. Pfade ohne Endung sind Seiten der Oberfläche und bekommen index.html
  return (req, res, path) => {
    if (!['GET', 'HEAD'].includes(req.method)) return false
    const name = files.has(path) ? path : extname(path) ? '' : '/index.html'
    const body = files.get(name)
    if (!body) return false
    res.writeHead(200, {
      ...headers,
      'content-type': TYPES[extname(name)] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': name.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
    return true
  }
}
