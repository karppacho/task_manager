/** How long a held scroll waits for the popstate of a step back (layers.ts waits up to 1.5 s for its own). */
const POP_WAIT_MS = 2000

/**
 * Puts the window at `top` now, before the frame is drawn, in the next frame, and once more in the frame after a popstate that
 * comes within two seconds. After a step back in history the browser puts back its own memory of the entry, and that memory may
 * belong to another screen: the layers step back by themselves when a level of «Отделы» is closed by hand or left for another
 * view. Returns the cancel (for the cleanup of an effect).
 */
export function holdScroll(top: number): () => void {
  const restore = () => window.scrollTo({ top })
  restore()
  let frame = requestAnimationFrame(restore)
  const onPop = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(restore)
  }
  window.addEventListener('popstate', onPop)
  const stop = window.setTimeout(() => window.removeEventListener('popstate', onPop), POP_WAIT_MS)
  return () => {
    cancelAnimationFrame(frame)
    window.clearTimeout(stop)
    window.removeEventListener('popstate', onPop)
  }
}
