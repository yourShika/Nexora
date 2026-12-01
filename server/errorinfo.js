// Macht aus einem Fehler technische Angaben ohne Inhalte, Namen, Pfade und Tokens. Server und App (src/errorlog.js) nutzen
// dieselben Regeln. Bewusst eine Positivliste: Texte aus dem eigenen Code oder von Bibliotheken können Titel und Namen
// enthalten. Darum bleibt die Meldung nur bei Fehlern der JavaScript-Engine, und auch dort nur bis zum ersten Zeichen,
// hinter dem Daten stehen können
const ENGINE = ['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']
const FRAME = /([\w.-]{1,80}\.(?:m?js|jsx|rs)):(\d{1,7})(?::(\d{1,7}))?/
export const AREAS = ['oberflaeche', 'ansicht', 'team', 'text', 'start', 'programm']

const word = (v, max = 40) => (typeof v === 'string' && new RegExp(`^[A-Za-z][A-Za-z0-9_]{0,${max - 1}}$`).test(v) ? v : '')
const short = (kind, text) => (ENGINE.includes(kind) && typeof text === 'string' ? text.split(/["'`„“”‚‘’«»<>{}[\]@/\\:=#\r\n]/)[0].replace(/\d+/g, '0').trim().slice(0, 120) : '')

// Nur Dateiname, Zeile und Spalte aus echten Aufrufzeilen, ohne Anhang wie ?t=1 aus der Entwicklung. Die Meldung am Anfang des Stacks zählt nicht
function places(stack, message) {
  if (typeof stack !== 'string') return ''
  const at = message ? stack.indexOf(message) : -1
  const calls = at >= 0 ? stack.slice(at + message.length) : stack
  return calls.split('\n').filter((line) => /^\s+at /.test(line)).map((line) => FRAME.exec(line.replace(/\?[^:)]*/, ''))?.[0]).filter(Boolean).slice(0, 5).join(' ')
}

export function describe(error) {
  if (!error || typeof error !== 'object') {
    // Fehler aus Rust und der Datenbank kommen als Text. Davon bleibt nur der Code von SQLite
    const code = /\(code: (\d{1,5})\)/.exec(String(error ?? ''))?.[1]
    return { kind: 'Text', code: code ? `SQLITE_${code}` : '', message: '', place: '' }
  }
  const kind = word(error.name) || 'Error'
  return { kind, code: word(error.code) || (Number.isInteger(error.status) ? `HTTP_${error.status}` : ''), message: short(kind, error.message), place: places(error.stack, error.message) }
}

// Angaben von außen (App, Protokolldatei) genauso streng prüfen. null: unbrauchbar
export function checked(entry) {
  if (!entry || typeof entry !== 'object' || !AREAS.includes(entry.area)) return null
  const kind = word(entry.kind)
  if (!kind) return null
  const place = typeof entry.place === 'string' ? entry.place.split(' ').slice(0, 5).filter((p) => FRAME.exec(p)?.[0] === p).join(' ') : ''
  const version = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(entry.version) ? entry.version : ''
  return { area: entry.area, kind, code: word(entry.code), message: short(kind, entry.message), place, version }
}
