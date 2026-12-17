/// <reference types="vite-plugin-pwa/client" />
import { registerSW } from 'virtual:pwa-register'

// Registration lives in bundled code: the server's CSP (script-src 'self') forbids inline scripts.

const UPDATE_CHECK_MS = 60 * 60 * 1000

let needRefresh = false
let updateSW: ((reloadPage?: boolean) => Promise<void>) | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** Call once from main.tsx. In `npm run dev` this is a no-op unless PWA_DEV=1. */
export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      needRefresh = true
      emit()
    },
    onRegisteredSW(_url, registration) {
      if (!registration) return
      const check = () => void registration.update().catch(() => {})
      // Installed apps stay open for days: look for a new version every hour and whenever the app
      // comes back to the screen (an iPhone app is rarely reloaded, it is reopened).
      setInterval(check, UPDATE_CHECK_MS)
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') check()
      })
    },
    onRegisterError(error) {
      console.warn('Service worker registration failed', error)
    },
  })
}

export const updateState = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
  needRefresh: (): boolean => needRefresh,
}

const RELOAD_FALLBACK_MS = 4000

/** Activates the waiting service worker; the page reloads when it takes over, or after a few seconds anyway. */
export function applyUpdate(): void {
  void updateSW?.(true)
  // The takeover event does not always come (seen on iPhone): the button must not stay dead.
  window.setTimeout(() => window.location.reload(), RELOAD_FALLBACK_MS)
}

export function dismissUpdate(): void {
  needRefresh = false
  emit()
}
