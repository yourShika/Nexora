// Zuweisen in Team-Listen. props.person bleibt die Liste der Namen, props.personIds = { Name: Konto-ID } merkt sich die Konten.
// Eine ID zählt nur, solange ihr Name noch dabei ist (wie server/assign.js)
import { personsOf } from './people.js'

const idOf = (props, name) => (props?.personIds && Object.hasOwn(props.personIds, name) ? props.personIds[name] : undefined)

// Ist dieses Konto zuständig?
export const hasAccount = (props, id) => personsOf(props?.person).some((n) => idOf(props, n) === id)

// Konten zu den Namen ergänzen. Nur neu dazugekommene Namen werden mit einem Mitglied verknüpft (Groß/klein egal) und
// heißen dann wie dieses: ein frei eingetragener Name, der schon dasteht, wird nie von selbst zum Konto.
// Ein mitgebrachtes Konto (Kopie, Wiederholung, umbenannt) geht vor dem Namen
export function withIds(next, before, members) {
  const old = new Set(personsOf(before?.person))
  const ids = {}
  const names = personsOf(next.person).map((name) => {
    const member = !old.has(name) && !idOf(next, name) && members.find((m) => m.label.toLowerCase() === name.trim().toLowerCase())
    const id = member ? member.id : idOf(old.has(name) ? before : next, name)
    const label = member ? member.label : name
    if (id) ids[label] = id
    return label
  })
  const { personIds, ...rest } = next
  if (names.length) rest.person = Array.isArray(next.person) ? [...new Set(names)] : names[0]
  return Object.keys(ids).length ? { ...rest, personIds: ids } : rest
}

// Namen zur Auswahl: zuerst die Mitglieder, dann die übrigen, nichts doppelt (Groß/klein egal)
export function namesWith(members, people) {
  const known = new Set(members.map((m) => m.label.toLowerCase()))
  return [...members.map((m) => m.label), ...people.map((p) => p.name).filter((n) => !known.has(n.toLowerCase()))]
}

// Person umbenannt: das Konto geht mit
export function renameIn(props, from, to) {
  const person = [...new Set(personsOf(props.person).map((p) => (p === from ? to : p)))]
  const id = idOf(props, from)
  if (!id) return { ...props, person }
  const { [from]: gone, ...rest } = props.personIds
  return { ...props, person, personIds: { ...rest, [to]: id } }
}

// Punkt in einer Team-Liste: mir zugewiesen oder noch ohne Zuständige. me: { id, names }. Ein frei eingetragener Name
// zählt als eigener, wenn er genau dem eigenen Namen entspricht
export function isMine(props, me) {
  const names = personsOf(props?.person)
  return !names.length || names.some((n) => {
    const id = idOf(props, n)
    return id ? id === me.id : me.names.some((x) => x && x.trim().toLowerCase() === n.trim().toLowerCase())
  })
}

// ---------- Eingang „Dir zugewiesen“ ----------

export const keyOf = (a) => `${a.notebook}/${a.node}/${a.at}`
export const EMPTY = { list: [], seen: [], told: [] } // seen: hier gesehen, dem Server noch nicht gemeldet; told: schon bekannt

// Neue Antwort vom Server übernehmen. news sind die, die dieser PC noch nicht kannte
export function takeAssigned(state, fromServer) {
  const keys = new Set(fromServer.map(keyOf))
  const seen = state.seen.filter((a) => keys.has(keyOf(a)))
  const hidden = new Set(seen.map(keyOf))
  const list = fromServer.filter((a) => !hidden.has(keyOf(a)))
  return { state: { list, seen, told: [...keys] }, news: list.filter((a) => !state.told.includes(keyOf(a))) }
}

export function seeAssigned(state, items) {
  const keys = new Set(items.map(keyOf))
  return { ...state, list: state.list.filter((a) => !keys.has(keyOf(a))), seen: [...state.seen.filter((a) => !keys.has(keyOf(a))), ...items] }
}

export function assignedMessage(news) {
  if (news.length === 1) return `${news[0].by} hat dir zugewiesen: ${news[0].title || 'Ohne Titel'}`
  const by = [...new Set(news.map((a) => a.by))]
  return `${news.length} Punkte wurden dir zugewiesen (${by.slice(0, 2).join(', ')}${by.length > 2 ? ' und andere' : ''})`
}
