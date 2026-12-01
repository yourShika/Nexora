// Tasten in der Seitenleiste nach dem üblichen Muster für Bäume (WAI-ARIA).
// items: sichtbare Einträge von oben nach unten, { id, level, foldable, open }; i: der aktuelle.
// Gibt zurück, was zu tun ist: { focus | toggle | open | rename: id }, {} für nichts (Taste ist trotzdem verbraucht)
// oder null, wenn die Taste hier nichts bedeutet
export function treeKey(key, items, i) {
  const it = items[i]
  if (!it) return null
  const focus = (x) => (x ? { focus: x.id } : {})
  switch (key) {
    case 'ArrowDown': return focus(items[i + 1])
    case 'ArrowUp': return focus(items[i - 1])
    case 'Home': return focus(items[0])
    case 'End': return focus(items.at(-1))
    case 'ArrowRight':
      if (it.foldable && !it.open) return { toggle: it.id }
      return items[i + 1]?.level > it.level ? focus(items[i + 1]) : {}
    case 'ArrowLeft':
      if (it.foldable && it.open) return { toggle: it.id }
      return focus(items.slice(0, i).findLast((x) => x.level < it.level))
    case 'Enter':
    case ' ': return { open: it.id }
    case 'F2': return { rename: it.id }
    default: return null
  }
}
