// Where the highlight and the hint card go: pure arithmetic on plain boxes, so it is tested with made-up rectangles.
// All boxes are in layout-viewport coordinates (what getBoundingClientRect gives and `position: fixed` uses).

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

export interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

/** The light window is this much bigger than the element on every side. */
export const SPOT_PAD = 7
/** The card keeps this far from the edges of the visible area (plus the safe area). */
export const EDGE = 12
/** The card keeps this far from the highlight. */
export const GAP = 12
export const CARD_WIDTH = 360
/** Up to this width the card is the compact phone one, stuck to the top or bottom edge. */
export const PHONE_MAX_WIDTH = 600

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 }

export const right = (b: Box) => b.left + b.width
export const bottom = (b: Box) => b.top + b.height

export function intersects(a: Box, b: Box): boolean {
  return a.left < right(b) && right(a) > b.left && a.top < bottom(b) && bottom(a) > b.top
}

/** The part of the visual viewport the card may use: inside the safe area and the outer margin. */
export function usableArea(viewport: Box, safe: Insets = NO_INSETS, edge: number = EDGE): Box {
  const left = viewport.left + Math.max(edge, safe.left)
  const top = viewport.top + Math.max(edge, safe.top)
  const rightEdge = right(viewport) - Math.max(edge, safe.right)
  const bottomEdge = bottom(viewport) - Math.max(edge, safe.bottom)
  return { left, top, width: Math.max(0, rightEdge - left), height: Math.max(0, bottomEdge - top) }
}

export function spotBox(target: Box, pad: number = SPOT_PAD): Box {
  return { left: target.left - pad, top: target.top - pad, width: target.width + pad * 2, height: target.height + pad * 2 }
}

/** Both sides of a rect need a size: a hidden or collapsed element has nothing to point at. */
export function hasSize(box: Box): boolean {
  return box.width > 0 && box.height > 0
}

/** Part of the box is inside the viewport. */
export function isOnScreen(box: Box, viewport: Box): boolean {
  return hasSize(box) && intersects(box, viewport)
}

export function isCompact(viewport: Box): boolean {
  return viewport.width <= PHONE_MAX_WIDTH
}

/** The card's width does not depend on where it goes, so it can be set before the card is measured. */
export function cardWidth(area: Box, compact: boolean): number {
  return compact ? area.width : Math.min(CARD_WIDTH, area.width)
}

export interface PlaceInput {
  /** The element to point at; null: nothing to point at, the card is shown without a frame. */
  target: Box | null
  /** The measured height of the card (its width is `cardWidth`). */
  cardHeight: number
  viewport: Box
  safe?: Insets
  prefer?: 'auto' | 'top' | 'bottom'
}

export interface Placement {
  /** `spot`: the target is lit and the card sits beside it. `plain`: no frame, the card alone. */
  mode: 'spot' | 'plain'
  left: number
  top: number
  width: number
  /** The card scrolls inside instead of growing past the visible area. */
  maxHeight: number
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max))

export function placeCard(input: PlaceInput): Placement {
  const { viewport, prefer = 'auto' } = input
  const area = usableArea(viewport, input.safe)
  const compact = isCompact(viewport)
  const width = cardWidth(area, compact)
  const height = Math.min(input.cardHeight, area.height)
  const base = { width, maxHeight: area.height }

  // Without a frame: docked to the bottom on a phone, in the middle on a desktop.
  const plain = (): Placement => ({
    mode: 'plain',
    ...base,
    left: area.left + (area.width - width) / 2,
    top: compact ? bottom(area) - height : area.top + (area.height - height) / 2,
  })

  if (!input.target || !hasSize(input.target)) return plain()
  const spot = spotBox(input.target)
  // Nothing to light when the element is outside the usable screen; no room for the card beside it is checked below.
  if (!isOnScreen(spot, area)) return plain()

  const cardAt = (left: number, top: number): Box => ({ left, top, width, height })
  // The card must stay clear of the frame by GAP, so the check is against a frame grown by it.
  const clear = (card: Box) => !intersects(card, spotBox(spot, GAP - 1))
  const inside = (card: Box) =>
    card.left >= area.left - 0.5 && card.top >= area.top - 0.5 && right(card) <= right(area) + 0.5 && bottom(card) <= bottom(area) + 0.5
  const centerX = spot.left + spot.width / 2
  const centerY = spot.top + spot.height / 2

  const candidates: Box[] = compact
    ? [cardAt(area.left, bottom(area) - height), cardAt(area.left, area.top)]
    : [
        cardAt(clamp(centerX - width / 2, area.left, right(area) - width), bottom(spot) + GAP),
        cardAt(clamp(centerX - width / 2, area.left, right(area) - width), spot.top - GAP - height),
        cardAt(right(spot) + GAP, clamp(centerY - height / 2, area.top, bottom(area) - height)),
        cardAt(spot.left - GAP - width, clamp(centerY - height / 2, area.top, bottom(area) - height)),
      ]
  // `top` asks for the upper side first: the second candidate of both layouts is the upper one on a phone, the first on a desktop.
  const upperFirst = prefer === 'top'
  const ordered = upperFirst && candidates.length > 1 ? [candidates[1]!, candidates[0]!, ...candidates.slice(2)] : candidates
  const chosen = ordered.find((card) => inside(card) && clear(card))
  if (!chosen) return plain()
  return { mode: 'spot', ...base, left: chosen.left, top: chosen.top }
}
