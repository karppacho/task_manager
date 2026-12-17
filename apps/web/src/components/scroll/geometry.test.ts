import { describe, expect, it } from 'vitest'
import { overflowState, scrollDestination } from './geometry'

describe('actual scroll boundaries', () => {
  it('ignores hidden/zero geometry and fractional overflow within two pixels', () => {
    expect(overflowState(0, 0, 800).overflow).toBe(false)
    expect(overflowState(0, 300, 301.9).overflow).toBe(false)
    expect(overflowState(0, 300, 302.1)).toEqual({ overflow: true, before: false, after: true })
  })
  it('reflects start, middle and end, clamping browser overscroll', () => {
    expect(overflowState(-10, 300, 900)).toEqual({ overflow: true, before: false, after: true })
    expect(overflowState(260, 300, 900)).toEqual({ overflow: true, before: true, after: true })
    expect(overflowState(599.5, 300, 900)).toEqual({ overflow: true, before: true, after: false })
    expect(overflowState(640, 300, 900).after).toBe(false)
  })
  it('does not let reserved controls sustain a nearly fitting menu after resize/content shrink', () => {
    expect(overflowState(0, 240, 302.1, 300).overflow).toBe(true)
    expect(overflowState(0, 240, 301.9, 300).overflow).toBe(false)
    expect(overflowState(0, 240, 280, 300).overflow).toBe(false)
    expect(overflowState(0, 320, 302.1, 380).overflow).toBe(false)
  })
})

describe('scroll destinations', () => {
  it('uses unequal measured columns and their gap, including partially swiped positions', () => {
    const stops = [0, 283.5, 601]
    expect(scrollDestination(0, 320, 970, 1, stops)).toBe(283.5)
    expect(scrollDestination(283.5, 320, 970, 1, stops)).toBe(601)
    expect(scrollDestination(400, 320, 970, -1, stops)).toBe(283.5)
    expect(scrollDestination(400, 320, 970, 1, stops)).toBe(601)
  })
  it('clamps the last column to the actual end and can return to the previous column', () => {
    expect(scrollDestination(266, 390, 798, 1, [0, 266, 532])).toBe(408)
    expect(scrollDestination(408, 390, 798, -1, [0, 266, 532])).toBe(266)
    expect(scrollDestination(408, 390, 798, 1, [0, 266, 532])).toBe(408)
  })
  it('pages long menus/strips with context and clamps both boundaries', () => {
    expect(scrollDestination(0, 300, 1100, 1)).toBe(240)
    expect(scrollDestination(760, 300, 1100, 1)).toBe(800)
    expect(scrollDestination(100, 300, 1100, -1)).toBe(0)
    expect(scrollDestination(0, 1200, 1100, 1)).toBe(0)
  })
})
