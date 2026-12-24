import { createHash } from 'node:crypto'
import { defineConfig } from 'vitest/config'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/** Writes a service worker that keeps the built app and its saved places, so both open without a connection. */
const offline = (): Plugin => ({
  name: 'offline',
  apply: 'build',
  generateBundle: {
    order: 'post',
    handler(_, bundle) {
      // Fonts for scripts no US street name needs are fetched only if used.
      const files = Object.keys(bundle).filter((f) => f !== 'index.html' && !/cyrillic|vietnamese|\.map$/.test(f)).sort()
      const page = bundle['index.html']
      const version = createHash('sha256').update(files.join() + (page?.type === 'asset' ? page.source : '')).digest('hex').slice(0, 10)
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `const NAME = 'intersection-fixer-${version}'
const FILES = ${JSON.stringify(['./', ...files])}
self.addEventListener('install', (e) => e.waitUntil(caches.open(NAME).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())))
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((all) => Promise.all(all.filter((k) => k.startsWith('intersection-fixer-') && k !== NAME).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())))
self.addEventListener('fetch', (e) => {
  const { request } = e
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return
  // The page itself comes from the network first, so a new version shows up at once.
  if (request.mode === 'navigate') e.respondWith(fetch(request).catch(() => caches.match('./', { ignoreVary: true })))
  else e.respondWith(caches.match(request, { ignoreVary: true }).then((hit) => hit ?? fetch(request)))
})
`,
      })
    },
  },
})

export default defineConfig({
  base: './', // relative asset paths, so any static host or subfolder works
  plugins: [react(), tailwindcss(), offline()],
  test: { testTimeout: 120_000 },
})
