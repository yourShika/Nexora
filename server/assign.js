// Neue Zuweisungen in Team-Listen. Im Punkt stehen Namen (props.person) und dazu die Konten (props.personIds = { Name: ID }).
// Eine ID zählt nur, solange ihr Name noch dabei ist; so passt beides auch nach gleichzeitigen Änderungen zusammen
const LIMIT = 200

export function assignedIds(props) {
  const p = typeof props === 'string' ? JSON.parse(props) : props
  const ids = p?.personIds
  if (!ids || typeof ids !== 'object') return new Set()
  const names = Array.isArray(p.person) ? p.person : p.person ? [p.person] : []
  return new Set(names.filter((n) => typeof n === 'string' && Object.hasOwn(ids, n) && typeof ids[n] === 'string').map((n) => ids[n]))
}

// Nach jeder Änderung an einem Punkt. mayRead(ID) prüft Konto und Zugriff: wer nichts sieht, erfährt auch nichts
export function trackAssigned(db, me, notebook, node, before, after, mayRead) {
  for (const id of before) if (!after.has(id)) db.prepare('DELETE FROM assignments WHERE notebook_id = ? AND node_id = ? AND user_id = ?').run(notebook, node, id)
  for (const id of after) {
    if (before.has(id) || id === me.id || !mayRead(id)) continue
    db.prepare('INSERT OR REPLACE INTO assignments (notebook_id, node_id, user_id, by_name, at, seen_at) VALUES (?, ?, ?, ?, ?, NULL)')
      .run(notebook, node, id, me.name, new Date().toISOString())
  }
}

// Eigene, noch nicht gesehene Zuweisungen; may(Notizbuch) prüft den Zugriff von heute
export function openAssigned(db, me, may) {
  return db.prepare(`SELECT a.notebook_id AS notebook, a.node_id AS node, n.title, l.title AS list, a.by_name AS "by", a.at
    FROM assignments a JOIN nodes n ON n.notebook_id = a.notebook_id AND n.id = a.node_id
    LEFT JOIN nodes l ON l.notebook_id = n.notebook_id AND l.id = n.parent_id
    WHERE a.user_id = ? AND a.seen_at IS NULL AND n.gone = 0 AND n.deleted_at IS NULL ORDER BY a.at DESC, a.node_id LIMIT ${LIMIT}`)
    .all(me.id).filter((a) => may(a.notebook))
}

// at gehört dazu: wurde der Punkt inzwischen neu zugewiesen, bleibt die neue Zuweisung offen
export function markSeen(db, me, items) {
  for (const i of items) {
    db.prepare('UPDATE assignments SET seen_at = ? WHERE notebook_id = ? AND node_id = ? AND user_id = ? AND at = ? AND seen_at IS NULL')
      .run(new Date().toISOString(), i.notebook, i.node, me.id, i.at)
  }
}
