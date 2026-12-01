// Alle festen Tastenkürzel an einer Stelle, für F1 und die Einstellungen. Neue Kürzel hier ergänzen.
// Die selbst wählbaren, die überall in Windows gelten, stehen in hotkey.js
export const SHORTCUTS = [
  ['Überall in Nexora', [
    ['Strg+K', 'Suchen und Befehle'],
    ['F1', 'Tastenkürzel zeigen'],
    ['Strg+Umschalt+F', 'Fokus-Modus'],
    ['Strg+Umschalt+L', 'Seitenleiste ein- oder ausklappen'],
    ['Strg+Z', 'Rückgängig: im Text der Text, sonst die letzte Änderung'],
    ['Strg+Y', 'Wiederholen'],
  ]],
  ['Reiter', [
    ['Strg+T', 'Neuer Reiter'],
    ['Strg+W', 'Reiter schließen'],
    ['Strg+Tab', 'Nächster Reiter, mit Umschalt der vorige'],
    ['Mittlere Maustaste', 'Seite in neuem Reiter öffnen'],
  ]],
  ['Auf einer Seite', [
    ['Strg+F', 'Auf der Seite suchen'],
    ['Enter oder F3', 'In der Suche weiter, mit Umschalt zurück'],
    ['/', 'Block einfügen'],
    ['[[', 'Seite verlinken'],
    ['@', 'Person erwähnen'],
    ['Strg+Klick', 'Freigaben, Ordner, RDP- und SSH-Links öffnen'],
  ]],
  ['Seitenleiste', [
    ['Pfeil hoch / runter', 'Eintrag wählen'],
    ['Pfeil rechts / links', 'Auf- oder zuklappen, weiter hinein oder zurück'],
    ['Pos1 / Ende', 'Erster oder letzter Eintrag'],
    ['Enter', 'Öffnen'],
    ['F2', 'Umbenennen'],
    ['Umschalt+F10', 'Menü des Eintrags'],
  ]],
  ['Tabelle einer Liste', [
    ['Umschalt+Klick auf ein Kästchen', 'Alle Punkte dazwischen auswählen'],
    ['Umschalt+Klick auf einen Spaltenkopf', 'Als weitere Ebene sortieren'],
  ]],
  ['Freie Seiten und Zeichnungen', [
    ['Esc', 'Auswahl aufheben, auf freien Seiten zurück zum Schreiben'],
    ['Entf', 'Auswahl löschen'],
    ['Strg+C / Strg+X / Strg+D', 'Auswahl kopieren, ausschneiden oder verdoppeln'],
    ['Strg+V', 'Mit dem Lasso einfügen'],
    ['Strg+Mausrad', 'Freie Seite vergrößern oder verkleinern'],
  ]],
]
