export const SCROLL_EPSILON = 2
export type ScrollAxis = 'x' | 'y'
export interface OverflowState { overflow: boolean; before: boolean; after: boolean }
export const NO_OVERFLOW: OverflowState = { overflow: false, before: false, after: false }

/** `available` excludes controls: adding a menu's arrows must not create their own overflow. */
export function overflowState(position: number, size: number, extent: number, available = size): OverflowState {
  if (size <= 0 || available <= 0 || extent - available <= SCROLL_EPSILON) return NO_OVERFLOW
  const end = Math.max(0, extent - size)
  const current = Math.max(0, Math.min(end, position))
  return { overflow: true, before: current > SCROLL_EPSILON, after: end - current > SCROLL_EPSILON }
}

/** Stops are measured from real column rectangles; a partial swipe goes to its next actual neighbour. */
export function scrollDestination(position: number, size: number, extent: number, direction: -1 | 1, stops?: readonly number[]): number {
  const end = Math.max(0, extent - size)
  const current = Math.max(0, Math.min(end, position))
  const targets = stops ? [...new Set([0, ...stops.map(value => Math.max(0, Math.min(end, value))), end])].sort((a, b) => a - b) : null
  const next = targets
    ? direction === 1 ? targets.find(value => value > current + SCROLL_EPSILON) ?? end : [...targets].reverse().find(value => value < current - SCROLL_EPSILON) ?? 0
    : current + direction * size * 0.8
  return Math.max(0, Math.min(end, next))
}
