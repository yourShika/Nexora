// Teile der UPDATE-Anweisung für einen Eintrag (db.js), ohne Tauri, damit die Tests sie mit SQLite prüfen können.
// props und config bestehen aus vielen Feldern. Mit dem Stand davor (base) werden nur die geänderten geschrieben: ein
// Fenster, das den neuesten Stand noch nicht kennt, setzt sonst zurück, was ein anderes, MCP oder der Abgleich geändert hat.
// Ändern zwei dasselbe Feld, gilt die spätere Änderung
const JSON_FIELDS = new Set(['props', 'config'])
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export const encode = (k, v) => (JSON_FIELDS.has(k) && v != null ? JSON.stringify(v) : v)

// Ausdruck für den neuen Wert, null ohne Änderung, undefined wenn nur Ersetzen geht
function merged(column, before, after, param) {
  if (!object(after) || (before != null && !object(before))) return
  const old = before ?? {}
  const keys = [...new Set([...Object.keys(old), ...Object.keys(after)])].filter((k) => !(k in after) || after[k] === undefined ? k in old : !same(old[k], after[k]))
  if (!keys.length) return null
  // Solche Namen findet SQLite in einem Pfad nicht sicher
  if (keys.some((k) => !k || /["\\]/.test(k))) return
  let sql = `CASE WHEN json_valid(${column}) THEN CASE json_type(${column}) WHEN 'object' THEN ${column} ELSE '{}' END ELSE '{}' END`
  for (const k of keys) {
    const path = param(`$."${k}"`)
    sql = after[k] === undefined ? `json_remove(${sql}, ${path})` : `json_set(${sql}, ${path}, json(${param(JSON.stringify(after[k]))}))`
  }
  return sql
}

// Nummern einer Liste reservieren: $1 Liste, $2 Anzahl, $3 Zeit; liefert first. Lesen und Hochzählen in einer Anweisung,
// damit Fenster, MCP und Abgleich nie dieselbe Nummer bekommen. Vergebene Nummern zählen mit, auch im Papierkorb:
// Strg+Z an den Einstellungen kann den Zähler zurücksetzen. CAST, weil das SQL-Plugin jede Zahl als Kommazahl übergibt
const number = (column, path) => `CASE WHEN json_valid(${column}) THEN CAST(json_extract(${column}, '${path}') AS INTEGER) END`
export const reserveSql = (guard = '') => `UPDATE nodes SET updated_at = $3, config = json_set(config, '$.nextNr', CAST($2 AS INTEGER) + MAX(
  COALESCE(${number('config', '$.nextNr')}, 1),
  1 + COALESCE((SELECT MAX(${number('r.props', '$.nr')}) FROM nodes r WHERE r.parent_id = nodes.id AND r.kind = 'row'), 0)))
  WHERE id = $1 AND kind = 'database' AND json_valid(config)${guard}
  RETURNING json_extract(config, '$.nextNr') - CAST($2 AS INTEGER) AS first`

// Gibt { sets, args, at } zurück; at: Spalte → Parameter ihres Werts. Weitere Parameter einfach an args anhängen
export function nodeSets(fields, base) {
  const args = []
  const param = (v) => `$${args.push(v)}`
  const sets = []
  const at = {}
  for (const [k, v] of Object.entries(fields)) {
    const sql = base && JSON_FIELDS.has(k) ? merged(k, base[k], v, param) : undefined
    if (sql === null) continue
    sets.push(`${k} = ${sql ?? (at[k] = param(encode(k, v)))}`)
  }
  return { sets, args, at }
}
