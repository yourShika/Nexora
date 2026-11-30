import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assignedMessage, EMPTY, hasAccount, isMine, namesWith, renameIn, seeAssigned, takeAssigned, withIds } from './assigned.js'

const members = [{ id: 'anna', label: 'Anna' }, { id: 'ben', label: 'Ben (ben@example.test)' }]

test('Nur neu gewählte Namen werden mit einem Konto verknüpft', () => {
  assert.deepEqual(withIds({ nr: 1, person: ['Anna', 'Lieferant'] }, { nr: 1 }, members), { nr: 1, person: ['Anna', 'Lieferant'], personIds: { Anna: 'anna' } })
  // Frei eingetragen und schon da: bleibt frei, auch wenn es inzwischen ein Konto mit dem Namen gibt
  assert.deepEqual(withIds({ person: ['Anna', 'Neu'] }, { person: 'Anna' }, members), { person: ['Anna', 'Neu'] })
  // Verknüpftes bleibt verknüpft, auch ohne Mitgliederliste (offline) oder nach Umbenennen des Kontos
  const before = { person: ['Alter Name'], personIds: { 'Alter Name': 'anna' } }
  assert.deepEqual(withIds({ ...before, status: 'x' }, before, []), { ...before, status: 'x' })
  // Entfernt: Konto auch
  assert.deepEqual(withIds({ ...before, person: null }, before, members), { person: null })
  assert.deepEqual(withIds({ person: ['toString'] }, {}, members), { person: ['toString'] })
  // @anna aus der Kurzeingabe; aus „anna“ und „Anna“ wird ein Eintrag
  assert.deepEqual(withIds({ person: 'anna' }, null, members), { person: 'Anna', personIds: { Anna: 'anna' } })
  assert.deepEqual(withIds({ person: ['Anna', 'anna'], personIds: { Anna: 'anna' } }, { person: 'Anna', personIds: { Anna: 'anna' } }, members), { person: ['Anna'], personIds: { Anna: 'anna' } })
  // Mitgebrachtes Konto geht vor dem Namen (Wiederholung, Kopie, umbenannt)
  assert.deepEqual(withIds({ person: ['Anna'], personIds: { Anna: 'x' } }, null, members).personIds, { Anna: 'x' })
  assert.ok(hasAccount(before, 'anna') && !hasAccount({ ...before, person: null }, 'anna') && !hasAccount(null, 'anna'))
})

test('Auswahl: Mitglieder zuerst, nichts doppelt', () => {
  assert.deepEqual(namesWith(members, [{ name: 'anna' }, { name: 'Lieferant' }]), ['Anna', 'Ben (ben@example.test)', 'Lieferant'])
})

test('Umbenennen nimmt das Konto mit', () => {
  assert.deepEqual(renameIn({ person: ['A', 'B'], personIds: { A: '1' } }, 'A', 'C'), { person: ['C', 'B'], personIds: { C: '1' } })
  assert.deepEqual(renameIn({ person: 'A' }, 'A', 'C'), { person: ['C'] })
})

test('Meine und freie Punkte: Konto geht vor Name', () => {
  const me = { id: 'anna', names: ['Anna', 'a.muster'] }
  assert.ok(isMine({}, me) && isMine({ person: [] }, me) && isMine(null, me))
  assert.ok(isMine({ person: ['Ben', 'X'], personIds: { X: 'anna' } }, me))
  assert.ok(isMine({ person: 'anna ' }, me) && isMine({ person: ['A.Muster'] }, me))
  assert.ok(!isMine({ person: ['Ben'] }, me))
  assert.ok(!isMine({ person: ['Anna'], personIds: { Anna: 'andere-anna' } }, me)) // Namensgleiche Kollegin
  assert.ok(!isMine({ person: ['Ben'], personIds: { Anna: 'anna' } }, me)) // Name ist nicht mehr dabei
  assert.ok(!isMine({ person: ['x'] }, { id: 'a', names: ['', undefined] }))
})

test('Eingang: Neues genau einmal, Gesehenes bleibt weg, auch ohne Verbindung', () => {
  const a = { notebook: 'n', node: '1', at: 't1', by: 'Mia', title: 'Eins' }
  const b = { notebook: 'n', node: '2', at: 't2', by: 'Tom', title: '' }
  let { state, news } = takeAssigned(EMPTY, [a])
  assert.deepEqual([news, state.list], [[a], [a]])
  ;({ state, news } = takeAssigned(state, [a, b]))
  assert.deepEqual(news, [b])
  state = seeAssigned(state, [a]) // noch nicht beim Server
  assert.deepEqual([state.list, state.seen], [[b], [a]])
  ;({ state, news } = takeAssigned(state, [a, b]))
  assert.deepEqual([news, state.list, state.seen], [[], [b], [a]])
  ;({ state, news } = takeAssigned(state, [b])) // angekommen
  assert.deepEqual(state.seen, [])
  // Neu zugewiesen: derselbe Punkt, neue Zeit
  const again = { ...a, at: 't3' }
  ;({ state, news } = takeAssigned(state, [again, b]))
  assert.deepEqual(news, [again])
})

test('Meldung: einzeln mit Titel, mehrere zusammengefasst', () => {
  assert.equal(assignedMessage([{ by: 'Mia', title: 'Server neu starten' }]), 'Mia hat dir zugewiesen: Server neu starten')
  assert.equal(assignedMessage([{ by: 'Mia', title: '' }]), 'Mia hat dir zugewiesen: Ohne Titel')
  assert.equal(assignedMessage([{ by: 'Mia' }, { by: 'Mia' }, { by: 'Tom' }, { by: 'Ute' }]), '4 Punkte wurden dir zugewiesen (Mia, Tom und andere)')
})
