// Where the levels of «Отделы» were left (decision 30.10, evening): a level's place is noted when a deeper one opens over it, and
// given back when Back of any kind returns to it. Level 0 is the cards, 1 the team or a person found by the search, 2 a person.

export interface LevelScroll {
  /** The level `depth` is left for a deeper one, scrolled to `top`; what was noted for the levels below it is forgotten. */
  leave(depth: number, top: number): void
  /** Back on the level `depth`: where it was left (null if that is not known); its place and the deeper ones are forgotten. */
  back(depth: number): number | null
}

export function createLevelScroll(): LevelScroll {
  const tops: (number | undefined)[] = []
  return {
    leave(depth, top) {
      tops.length = depth + 1
      tops[depth] = top
    },
    back(depth) {
      const top = tops[depth]
      tops.length = Math.min(tops.length, depth)
      return top ?? null
    },
  }
}
