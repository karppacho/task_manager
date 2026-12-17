// Whether a «Помощь» tour is on screen, for the parts of the app that must not take its scrolling for the person's own: the task
// chat marks itself read when it comes into view, and a tour brings its anchors into view.

let running = false
const activityListeners = new Set<() => void>()
const endListeners = new Set<() => void>()

export function tourRunning(): boolean {
  return running
}

export function onTourActivityChange(listener: () => void): () => void {
  activityListeners.add(listener)
  return () => { activityListeners.delete(listener) }
}

/** Called after every tour ends; the returned function stops it. */
export function onTourEnd(listener: () => void): () => void {
  endListeners.add(listener)
  return () => {
    endListeners.delete(listener)
  }
}

/** The tour host's switch. */
export function setTourRunning(next: boolean): void {
  if (running === next) return
  running = next
  for (const listener of [...activityListeners]) listener()
  if (!next) for (const listener of [...endListeners]) listener()
}
