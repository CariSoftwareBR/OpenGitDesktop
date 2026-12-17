import { startTauriBackend } from '@backend'

// window.api has to exist before any module of the UI loads, as the Electron
// preload guaranteed: main.tsx (and the browser-preview stub) come after it.
await startTauriBackend()
await import('./main')
