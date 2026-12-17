import { useSyncExternalStore } from 'react'
import { isIos, isStandalone } from './usePush'

/** Chrome/Edge only; not in the DOM typings. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export type InstallMode =
  /** The browser handed over its install prompt (Chrome/Edge on Android and desktop). */
  | 'prompt'
  /** iPhone/iPad in Safari: no prompt, only Поделиться → На экран «Домой». */
  | 'ios'
  /** Android without a prompt (another browser, or Chrome has not offered it yet): the browser menu. */
  | 'menu'
  /** Already installed, or a desktop browser that cannot install. */
  | 'none'

let deferred: BeforeInstallPromptEvent | null = null
let installed = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/**
 * Call once from main.tsx, before React: Chrome fires beforeinstallprompt early and only once per page.
 * The event is kept without preventDefault, so Chrome may still show its own offer as well.
 */
export function listenForInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    deferred = event as BeforeInstallPromptEvent
    emit()
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    installed = true
    emit()
  })
}

function currentMode(): InstallMode {
  if (installed || isStandalone()) return 'none'
  if (deferred) return 'prompt'
  if (isIos()) return 'ios'
  return /Android/i.test(navigator.userAgent) ? 'menu' : 'none'
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useInstallMode(): InstallMode {
  return useSyncExternalStore(subscribe, currentMode)
}

/** Shows the browser's install dialog; a prompt event works once, a dismissed one comes back on a later visit. */
export async function promptInstall(): Promise<void> {
  const event = deferred
  if (!event) return
  deferred = null
  emit()
  await event.prompt()
  if ((await event.userChoice).outcome === 'accepted') {
    installed = true
    emit()
  }
}
