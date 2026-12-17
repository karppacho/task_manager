import { isIos } from '../pwa/usePush'
import { PHONE_QUERY } from '../useMedia'
import type { Layers } from './layers'

interface NativeCloseWatcher {
  onclose: (() => void) | null
  destroy(): void
}
type CloseWatcherWindow = Window & { CloseWatcher?: new () => NativeCloseWatcher }

/** Android's close request is separate from history Back. Never intercept desktop or iOS navigation. */
export function watchMobileClose(onClose: () => void): () => void {
  const phone = window.matchMedia?.(PHONE_QUERY)
  const touch = window.matchMedia?.('(pointer: coarse)')
  const NativeWatcher = (window as CloseWatcherWindow).CloseWatcher
  let watcher: NativeCloseWatcher | null = null
  let closed = false

  const refresh = () => {
    const enabled = !closed && phone?.matches && touch?.matches && !isIos() && NativeWatcher
    if (!enabled) {
      watcher?.destroy()
      watcher = null
    } else if (!watcher) {
      watcher = new NativeWatcher()
      watcher.onclose = () => {
        watcher = null // Native CloseWatcher is single-use, already destroyed before this event.
        closed = true
        onClose()
      }
    }
  }
  refresh()
  phone?.addEventListener('change', refresh)
  touch?.addEventListener('change', refresh)
  return () => {
    closed = true
    watcher?.destroy()
    watcher = null
    phone?.removeEventListener('change', refresh)
    touch?.removeEventListener('change', refresh)
  }
}

/**
 * Only an empty stack owns the root watcher. A dialog supplies its own native watcher; grouping it with
 * the root one would close the dialog and open the menu on the same Back. Wait for closed dialogs to unmount.
 */
export function watchRootMobileClose(registry: Pick<Layers, 'hasLayers' | 'onChange'>, openMenu: () => void): () => void {
  let stop: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const refresh = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    if (registry.hasLayers()) {
      stop?.()
      stop = null
    } else if (!stop) {
      timer = setTimeout(() => {
        timer = null
        if (!registry.hasLayers() && !stop) stop = watchMobileClose(openMenu)
      }, 0)
    }
  }
  const off = registry.onChange(refresh)
  refresh()
  return () => {
    off()
    if (timer !== null) clearTimeout(timer)
    stop?.()
  }
}
