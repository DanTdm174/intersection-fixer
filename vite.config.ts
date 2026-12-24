import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  base: './', // relative asset paths, so any static host or subfolder works
  plugins: [react(), tailwindcss()],
  test: { testTimeout: 120_000 },
})
