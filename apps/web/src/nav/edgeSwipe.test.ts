import { describe, expect, it } from 'vitest'
import { isBackSwipe, startsInScrolledRight, swipeAction, type SwipeInput } from './edgeSwipe'

describe('swipeAction', () => {
  const at = (state: Partial<Parameters<typeof swipeAction>[1]> = {}) => ({ waitedAtStart: false, layers: false, guard: false, ...state })

  it('closes a layer that waited for a tap when the swipe began (a task from a push): the first swipe closes it', () => {
    // By the end of the swipe the tap has laid the watchman and the task's entry.
    expect(swipeAction(true, at({ waitedAtStart: true, layers: true, guard: true }))).toBe('close-top')
  })

  it('opens the menu when nothing is open, and leaves an open layer to the system swipe', () => {
    expect(swipeAction(true, at())).toBe('open-menu')
    expect(swipeAction(true, at({ layers: true }))).toBe('none')
    expect(swipeAction(true, at({ guard: true }))).toBe('none')
  })

  it('does nothing for a touch that is not a Back swipe', () => {
    expect(swipeAction(false, at({ waitedAtStart: true, layers: true }))).toBe('none')
    expect(swipeAction(false, at())).toBe('none')
  })
})

const swipe = (patch: Partial<SwipeInput> = {}): SwipeInput => ({
  startX: 8,
  startY: 400,
  endX: 120,
  endY: 410,
  startedInScrolledRight: false,
  cancelled: false,
  popped: false,
  multiTouch: false,
  ...patch,
})

describe('isBackSwipe', () => {
  it('a long horizontal swipe from the left edge is Back', () => {
    expect(isBackSwipe(swipe())).toBe(true)
  })

  it('a touch that starts away from the edge is not', () => {
    expect(isBackSwipe(swipe({ startX: 60 }))).toBe(false)
  })

  it('a short swipe is not', () => {
    expect(isBackSwipe(swipe({ endX: 50 }))).toBe(false)
  })

  it('a leftward swipe is not', () => {
    expect(isBackSwipe(swipe({ startX: 5, endX: -40 }))).toBe(false)
  })

  it('a mostly vertical swipe (scrolling) is not', () => {
    expect(isBackSwipe(swipe({ endX: 90, endY: 560 }))).toBe(false)
  })

  it('iOS took the gesture (touchcancel) or went back itself (popstate): do nothing', () => {
    expect(isBackSwipe(swipe({ cancelled: true }))).toBe(false)
    expect(isBackSwipe(swipe({ popped: true }))).toBe(false)
  })

  it('two fingers are not', () => {
    expect(isBackSwipe(swipe({ multiTouch: true }))).toBe(false)
  })

  it('a swipe that starts in a scroller scrolled to the right scrolls it back instead', () => {
    expect(isBackSwipe(swipe({ startedInScrolledRight: true }))).toBe(false)
  })
})

describe('startsInScrolledRight', () => {
  interface FakeNode {
    scrollLeft: number
    scrollWidth: number
    clientWidth: number
    parentElement: FakeNode | null
  }
  const node = (scrollLeft: number, scrollWidth: number, clientWidth: number, parentElement: FakeNode | null = null): FakeNode => ({
    scrollLeft,
    scrollWidth,
    clientWidth,
    parentElement,
  })

  it('finds a scrolled scroller among the ancestors', () => {
    const board = node(240, 1200, 390)
    const card = node(0, 300, 300, board)
    expect(startsInScrolledRight(card)).toBe(true)
  })

  it('a scroller at its start does not count', () => {
    expect(startsInScrolledRight(node(0, 1200, 390, node(0, 390, 390)))).toBe(false)
  })

  it('no target is not scrolled', () => {
    expect(startsInScrolledRight(null)).toBe(false)
  })
})
