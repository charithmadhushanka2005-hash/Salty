import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

function clearLegacyPrototypeStorage() {
  const legacyKeys = [
    'clothing_pos_stock',
    'clothing_pos_workers',
    'clothing_pos_bills',
  ]
  for (const storage of [window.localStorage, window.sessionStorage]) {
    try {
      for (const key of legacyKeys) {
        storage.removeItem(key)
      }
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index)
        if (key && key.startsWith('clothing_pos_')) {
          storage.removeItem(key)
        }
      }
    } catch {
      // Ignore storage access errors in restricted environments.
    }
  }
}

clearLegacyPrototypeStorage()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
