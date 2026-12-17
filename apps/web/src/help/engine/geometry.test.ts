import { describe, expect, it } from 'vitest'
import {
  CARD_WIDTH,
  EDGE,
  GAP,
  bottom,
  intersects,
  isOnScreen,
  placeCard,
  right,
  spotBox,
  usableArea,
  type Box,
} from './geometry'

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, width, height })
const PHONE = box(0, 0, 375, 812)
const DESKTOP = box(0, 0, 1280, 800)
const CARD_H = 180

function inside(card: Box, area: Box) {
  return card.left >= area.left && card.top >= area.top && right(card) <= right(area) && bottom(card) <= bottom(area)
}
const cardBox = (p: ReturnType<typeof placeCard>): Box => box(p.left, p.top, p.width, Math.min(CARD_H, p.maxHeight))

describe('usable area', () => {
  it('keeps the outer margin and the safe area, whichever is bigger', () => {
    expect(usableArea(PHONE, { top: 47, right: 0, bottom: 34, left: 0 })).toEqual(box(EDGE, 47, 375 - 2 * EDGE, 812 - 47 - 34))
  })

  it('follows the visual viewport that the on-screen keyboard shrinks', () => {
    const area = usableArea(box(0, 0, 375, 330))
    expect(bottom(area)).toBe(330 - EDGE)
  })
})

describe('placeCard on a phone', () => {
  const safe = { top: 47, right: 0, bottom: 34, left: 0 }

  it('docks the card to the bottom when the target is in the upper part', () => {
    const p = placeCard({ target: box(300, 60, 40, 36), cardHeight: CARD_H, viewport: PHONE, safe })
    expect(p.mode).toBe('spot')
    expect(bottom(cardBox(p))).toBe(812 - 34)
    expect(p.width).toBe(375 - 2 * EDGE)
    expect(intersects(cardBox(p), spotBox(box(300, 60, 40, 36)))).toBe(false)
  })

  it('moves the card to the top when the target is at the bottom', () => {
    const p = placeCard({ target: box(20, 700, 335, 48), cardHeight: CARD_H, viewport: PHONE, safe })
    expect(p.mode).toBe('spot')
    expect(p.top).toBe(47)
  })

  it('shows no frame when the card fits neither above nor below the target', () => {
    const p = placeCard({ target: box(20, 200, 335, 400), cardHeight: 300, viewport: PHONE, safe })
    expect(p.mode).toBe('plain')
    expect(p.top + 300).toBe(812 - 34)
  })

  it('shows no frame for a target outside the screen', () => {
    expect(placeCard({ target: box(-300, 60, 280, 40), cardHeight: CARD_H, viewport: PHONE }).mode).toBe('plain')
    expect(placeCard({ target: box(20, 2000, 80, 40), cardHeight: CARD_H, viewport: PHONE }).mode).toBe('plain')
  })

  it('shows no frame for an element with no size (hidden) or none at all', () => {
    expect(placeCard({ target: box(20, 60, 0, 0), cardHeight: CARD_H, viewport: PHONE }).mode).toBe('plain')
    expect(placeCard({ target: null, cardHeight: CARD_H, viewport: PHONE }).mode).toBe('plain')
  })

  it('honours placement: top', () => {
    const p = placeCard({ target: box(100, 400, 100, 40), cardHeight: CARD_H, viewport: PHONE, prefer: 'top' })
    expect(p.top).toBe(EDGE)
  })

  it('with the keyboard up the card stays inside the smaller visual viewport', () => {
    const vv = box(0, 0, 375, 330)
    const p = placeCard({ target: box(20, 40, 335, 48), cardHeight: CARD_H, viewport: vv })
    expect(inside(cardBox(p), usableArea(vv))).toBe(true)
    if (p.mode === 'spot') expect(intersects(cardBox(p), spotBox(box(20, 40, 335, 48)))).toBe(false)
  })

  it('a tall card (big text) is limited to the visible area so that it can scroll inside', () => {
    const p = placeCard({ target: null, cardHeight: 5000, viewport: PHONE })
    expect(p.maxHeight).toBe(812 - 2 * EDGE)
    expect(p.top).toBe(EDGE)
  })

  it('moves with the visual viewport when it is scrolled by pinch or keyboard', () => {
    const vv = box(0, 120, 375, 400)
    const p = placeCard({ target: null, cardHeight: CARD_H, viewport: vv })
    expect(p.top).toBeGreaterThanOrEqual(120 + EDGE)
    expect(bottom(cardBox(p))).toBeLessThanOrEqual(520 - EDGE)
  })
})

describe('placeCard on a desktop', () => {
  it('puts the card below the target, 360 px wide, centred on it', () => {
    const target = box(600, 100, 120, 40)
    const p = placeCard({ target, cardHeight: CARD_H, viewport: DESKTOP })
    expect(p.mode).toBe('spot')
    expect(p.width).toBe(CARD_WIDTH)
    expect(p.top).toBe(bottom(spotBox(target)) + GAP)
    expect(p.left).toBe(660 - CARD_WIDTH / 2)
  })

  it('goes above when there is no room below', () => {
    const target = box(600, 700, 120, 40)
    const p = placeCard({ target, cardHeight: CARD_H, viewport: DESKTOP })
    expect(p.mode).toBe('spot')
    expect(bottom(cardBox(p))).toBeLessThan(spotBox(target).top)
  })

  it('goes to the side for a tall target, never over it', () => {
    const target = box(10, 20, 220, 760)
    const p = placeCard({ target, cardHeight: CARD_H, viewport: DESKTOP })
    expect(p.mode).toBe('spot')
    expect(p.left).toBeGreaterThanOrEqual(right(spotBox(target)) + GAP)
  })

  it('keeps the card inside the screen next to the right edge', () => {
    const target = box(1200, 100, 60, 40)
    const p = placeCard({ target, cardHeight: CARD_H, viewport: DESKTOP })
    expect(inside(cardBox(p), usableArea(DESKTOP))).toBe(true)
    expect(right(cardBox(p))).toBe(1280 - EDGE)
  })

  it('shows no frame when nothing fits (a target as big as the screen)', () => {
    expect(placeCard({ target: box(0, 0, 1280, 800), cardHeight: CARD_H, viewport: DESKTOP }).mode).toBe('plain')
  })

  it('centres the card when there is no frame', () => {
    const p = placeCard({ target: null, cardHeight: CARD_H, viewport: DESKTOP })
    expect(p.left).toBe((1280 - CARD_WIDTH) / 2)
    expect(p.top).toBe((800 - CARD_H) / 2)
  })
})

describe('isOnScreen', () => {
  it('a drawer off the left edge is not, a half visible element is', () => {
    expect(isOnScreen(box(-300, 0, 280, 800), PHONE)).toBe(false)
    expect(isOnScreen(box(-10, 0, 280, 800), PHONE)).toBe(true)
    expect(isOnScreen(box(0, 0, 0, 40), PHONE)).toBe(false)
  })
})
