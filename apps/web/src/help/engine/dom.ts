// The browser side of the engine: finding anchors on the page. Kept apart from the pure parts (anchors, geometry).
import type { AnchorEnv } from './anchors'
import { hasSize, isOnScreen, type Box, type Insets } from './geometry'

export function toBox(rect: DOMRect): Box {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

/** The visual viewport (it shrinks under the on-screen keyboard) in layout-viewport coordinates. */
export function visualViewportBox(): Box {
  const vv = window.visualViewport
  return vv
    ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }
}

/** Safe-area insets, read from a probe element whose padding is `env(safe-area-inset-*)`. */
export function readSafeInsets(probe: Element | null): Insets {
  if (!probe) return { top: 0, right: 0, bottom: 0, left: 0 }
  const style = getComputedStyle(probe)
  const px = (value: string) => Number.parseFloat(value) || 0
  return { top: px(style.paddingTop), right: px(style.paddingRight), bottom: px(style.paddingBottom), left: px(style.paddingLeft) }
}

function isRendered(el: HTMLElement): boolean {
  return hasSize(toBox(el.getBoundingClientRect())) && getComputedStyle(el).visibility !== 'hidden'
}

/**
 * The element of the current layout for the first name that has one. A copy on the screen wins over a rendered one
 * outside it (the phone menu drawer sits off-screen while closed); a rendered one may still be scrolled into view later.
 */
export function findAnchor(names: readonly string[]): HTMLElement | null {
  const viewport = visualViewportBox()
  let offScreen: HTMLElement | null = null
  for (const name of names) {
    for (const el of document.querySelectorAll<HTMLElement>(`[data-help="${CSS.escape(name)}"]`)) {
      if (!isRendered(el)) continue
      if (isOnScreen(toBox(el.getBoundingClientRect()), viewport)) return el
      offScreen ??= el
    }
  }
  return offScreen
}

/** The element is what a tap at its middle would hit: nothing (a modal window, the drawer) covers it. */
export function isReachable(el: HTMLElement): boolean {
  const box = toBox(el.getBoundingClientRect())
  const viewport = visualViewportBox()
  if (!isOnScreen(box, viewport)) return false
  const x = Math.min(Math.max(box.left + box.width / 2, 0), window.innerWidth - 1)
  const y = Math.min(Math.max(box.top + box.height / 2, 0), window.innerHeight - 1)
  const hit = document.elementFromPoint(x, y)
  return !!hit && (el.contains(hit) || hit.contains(el))
}

export const domAnchorEnv: AnchorEnv<HTMLElement> = {
  find: findAnchor,
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done)
    }),
}
