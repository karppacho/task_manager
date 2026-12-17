import { useEffect, type RefObject } from 'react'

// Open modal windows (Sheet, TaskPanel) in the order they opened. A <dialog> opened with showModal() sits in the
// browser's top layer, above anything drawn in the page: the «Помощь» tour draws inside the topmost one.
const roots: HTMLElement[] = []

/** Adds a window; the returned function takes it out again. */
export function registerOverlayRoot(element: HTMLElement): () => void {
  roots.push(element)
  return () => {
    const index = roots.lastIndexOf(element)
    if (index >= 0) roots.splice(index, 1)
  }
}

/** The window keeps itself in the registry while it is on screen. */
export function useOverlayRoot(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = ref.current
    return element ? registerOverlayRoot(element) : undefined
  }, [ref])
}

/** Where a tour draws: the topmost open window, or the page itself. */
export function topOverlayRoot(): HTMLElement {
  return roots[roots.length - 1] ?? document.body
}
