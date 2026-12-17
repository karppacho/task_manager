import { describe, expect, it } from 'vitest'
import { createLevelScroll } from './levelScroll'

describe('createLevelScroll', () => {
  it('gives back the place a level was left at', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 820)
    expect(scroll.back(0)).toBe(820)
  })

  it('goes back one level at a time: the team, then the cards', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 820)
    scroll.leave(1, 300)
    expect(scroll.back(1)).toBe(300)
    expect(scroll.back(0)).toBe(820)
  })

  it('jumps over a level (the breadcrumb of the cards from a person) and forgets the levels in between', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 820)
    scroll.leave(1, 300)
    expect(scroll.back(0)).toBe(820)
    expect(scroll.back(1)).toBeNull()
  })

  it('forgets a place once given back: the level is noted afresh when it is left again', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 820)
    expect(scroll.back(0)).toBe(820)
    expect(scroll.back(0)).toBeNull()
    scroll.leave(0, 40)
    expect(scroll.back(0)).toBe(40)
  })

  it('forgets the deeper levels when a level is left again', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 820)
    scroll.leave(1, 300)
    expect(scroll.back(1)).toBe(300)
    // Another person from the same team: the team's place is the new one.
    scroll.leave(1, 520)
    expect(scroll.back(1)).toBe(520)
    expect(scroll.back(0)).toBe(820)
  })

  it('knows nothing of a level that was never left', () => {
    const scroll = createLevelScroll()
    expect(scroll.back(0)).toBeNull()
    expect(scroll.back(2)).toBeNull()
    scroll.leave(1, 300)
    expect(scroll.back(0)).toBeNull()
  })

  it('keeps the top of the page as a place of its own', () => {
    const scroll = createLevelScroll()
    scroll.leave(0, 0)
    expect(scroll.back(0)).toBe(0)
  })
})
