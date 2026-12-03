import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// Weboberfläche des Servers; der Server liefert das Ergebnis aus server/public aus
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss()],
  server: { port: 1430, strictPort: true, proxy: { '/api/': 'http://127.0.0.1:8093', '/health': 'http://127.0.0.1:8093' } },
  // Nichts als data: einbetten, die Schutz-Kopfzeilen erlauben Schriften nur als eigene Dateien
  build: { outDir: '../public', emptyOutDir: true, target: 'es2022', assetsInlineLimit: 0 },
})
