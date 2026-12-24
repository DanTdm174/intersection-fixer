import '@fontsource-variable/overpass'
import './index.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)

// Keeps the app and its saved places working without a connection. The page runs the same if this is refused.
if (import.meta.env.PROD && import.meta.env.VITE_OFFLINE !== '1' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => undefined)
}
