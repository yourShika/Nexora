// Grundbausteine des Editors mit Korrekturen fürs Markdown. Ohne Oberfläche, damit die Tests dieselben Regeln prüfen
import StarterKit from '@tiptap/starter-kit'

// Adressen mit Leerzeichen oder einzelnen Klammern gehören in <…>. Ohne das ist der Link beim nächsten Öffnen nur noch Text
// und bekommt dazu Backslashes
export function linkTarget(href) {
  let depth = 0
  for (const c of href) if ((depth += c === '(' ? 1 : c === ')' ? -1 : 0) < 0) break
  return /[\s<>]/.test(href) || depth ? `<${href.replace(/[<>\n]/g, encodeURIComponent)}>` : href
}

const FIX = {
  // Code darf auch fett, kursiv oder ein Link sein, im Markdown kommt das oft vor. Niedrigste Priorität heißt innerste
  // Auszeichnung: sonst wird aus *`x`* beim Speichern `*x*`, und die Sternchen stehen im Code
  code: { excludes: '', priority: 1 },
  link: {
    renderMarkdown: (node, h) => `[${h.renderChildren(node)}](${linkTarget(node.attrs?.href ?? '')}${node.attrs?.title ? ` "${node.attrs.title}"` : ''})`,
  },
}

export const Grundlage = StarterKit.extend({
  addExtensions() {
    return this.parent().map((e) => (FIX[e.name] ? e.extend(FIX[e.name]) : e))
  },
})
