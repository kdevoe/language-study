import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { loadReadingData } from './services/furigana'
import { initMonitoring } from './services/monitoring'
import { ErrorBoundary } from './components/ErrorBoundary'
import { useAppStore } from './services/store'

// Prime the per-kanji reading tables (#36) as early as possible — alignReading
// degrades to the coarser okurigana aligner until they land, and enrichment
// STORES its furiganaMap, so a pre-load alignment would persist. Fire-and-forget:
// the chunk is code-split and loads well before the first lookup's network
// round-trip completes.
loadReadingData()

// Error monitoring (path-forward §0.3) — no-op unless VITE_SENTRY_DSN is set.
initMonitoring()

// The store is saved in IndexedDB (persistStorage.ts), which loads
// asynchronously: render once it has, so the first screen is the saved state,
// not the defaults (onboarding, an empty deck). Then save straight away, which
// moves an old localStorage copy into IndexedDB and frees localStorage.
let rendered = false
const render = () => {
  if (rendered) return
  rendered = true
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  )
  useAppStore.setState({})
}
if (useAppStore.persist.hasHydrated()) render()
else {
  useAppStore.persist.onFinishHydration(render)
  // A failed hydration never finishes; the app still opens (saving stays off).
  setTimeout(render, 10_000)
}
