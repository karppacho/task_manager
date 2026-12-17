// The own "Back" gesture for iPhone: a swipe from the left edge that opens the menu when nothing is open (with something open
// the system swipe goes back by itself). Pure rules; the touch handlers live in useBackNavigation.

/** The touch must start this close to the left edge. */
export const EDGE_PX = 20
/** ...and travel at least this far to the right. */
export const MIN_TRAVEL_PX = 60
/** ...mostly horizontally: the horizontal distance is at least this many times the vertical one. */
export const HORIZONTAL_RATIO = 1.5

export interface SwipeInput {
  startX: number
  startY: number
  endX: number
  endY: number
  /** The touch began inside something scrolled to the right (scrollLeft > 0): the swipe scrolls it back. */
  startedInScrolledRight: boolean
  /** iOS took the gesture itself (touchcancel). */
  cancelled: boolean
  /** A popstate happened while the finger was down: the system already went back. */
  popped: boolean
  /** More than one finger. */
  multiTouch: boolean
}

export function isBackSwipe(swipe: SwipeInput): boolean {
  if (swipe.cancelled || swipe.popped || swipe.multiTouch || swipe.startedInScrolledRight) return false
  const dx = swipe.endX - swipe.startX
  const dy = Math.abs(swipe.endY - swipe.startY)
  return swipe.startX <= EDGE_PX && dx >= MIN_TRAVEL_PX && dx >= dy * HORIZONTAL_RATIO
}

export type SwipeAction = 'close-top' | 'open-menu' | 'none'

/**
 * What our own swipe does once it is a Back swipe:
 * - a layer waited for a tap when the finger went down (a task opened by a push, no history entry of ours yet): iOS had
 *   nowhere to go back to, so the swipe closes the layer itself. The tap that ended it has just laid the entries, and closing
 *   goes back one, onto the watchman — one navigation, not two;
 * - nothing open and no watchman: the menu;
 * - otherwise the system swipe goes back by itself.
 */
export function swipeAction(back: boolean, state: { waitedAtStart: boolean; layers: boolean; guard: boolean }): SwipeAction {
  if (!back) return 'none'
  if (state.waitedAtStart) return 'close-top'
  return !state.layers && !state.guard ? 'open-menu' : 'none'
}

interface ScrollNode {
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
  parentElement: ScrollNode | null
}

/** True when the touch target or an ancestor is a horizontal scroller that is scrolled away from its start. */
export function startsInScrolledRight(target: ScrollNode | null): boolean {
  for (let node = target; node; node = node.parentElement) {
    if (node.scrollLeft > 0 && node.scrollWidth > node.clientWidth) return true
  }
  return false
}
