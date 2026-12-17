// The colours of «Отделы и офисы»: six pastel families. A family is two light backgrounds and one fuller tone for the round icons and
// the initials; its values are the custom properties of `.offices .tint-<family>` in offices.css. Here is only who gets which family.

export const TINTS = ['yellow', 'peach', 'mint', 'blue', 'lavender', 'pink'] as const
export type Tint = (typeof TINTS)[number]

/** The class of a family (offices.css). */
export const tintClass = (tint: Tint): string => `tint-${tint}`

/** The family of the section at this place of the list, round and round: two neighbours never share one. */
export function sectionTint(index: number): Tint {
  const place = Number.isFinite(index) ? Math.trunc(index) : 0
  return TINTS[((place % TINTS.length) + TINTS.length) % TINTS.length]
}

/**
 * The family of a person, from a hash of their id: the same on every screen of the tab and on every visit. FNV-1a, then the
 * finalizer of murmur3 so that ids which differ in a last character do not walk the families in a row.
 */
export function personTint(id: string): Tint {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return TINTS[(hash >>> 0) % TINTS.length]
}

export interface CardLook {
  tint: Tint
  /** Which of the family's two light backgrounds: the cards of a section take them in turn. */
  shade: 0 | 1
  /** The department the card sits under: its icon is chosen by the name. */
  unit: string
}

/**
 * How each card of the sections looks, by the card's key. Sections get their families in order; inside one the cards alternate. A
 * search shows some of the cards, and they keep the look they have among all of them, so the colours do not jump while typing.
 */
export function cardLooks(sections: readonly { title: string; cards: readonly { key: string }[] }[]): Map<string, CardLook> {
  const looks = new Map<string, CardLook>()
  sections.forEach((section, index) => {
    const tint = sectionTint(index)
    section.cards.forEach((card, place) => looks.set(card.key, { tint, shade: place % 2 === 0 ? 0 : 1, unit: section.title }))
  })
  return looks
}
