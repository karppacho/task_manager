/**
 * A small seeded generator (mulberry32, as in db/demo.ts): the made-up company and its history are the same on every run,
 * so a «before» and an «after» measurement read the same data.
 */
export interface Rng {
  /** [0, 1) */
  next(): number
  /** An integer from `from` to `to`, both included. */
  int(from: number, to: number): number
  chance(probability: number): boolean
  pick<T>(list: readonly T[]): T
  /** An item with the odds `weight` gives it (not normalized). */
  weighted<T>(list: readonly T[], weight: (item: T) => number): T
  /** Standard normal (Box–Muller). */
  normal(): number
  /** A shuffled copy. */
  shuffle<T>(list: readonly T[]): T[]
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1))
  const pick = <T>(list: readonly T[]): T => {
    if (list.length === 0) throw new RangeError('pick from an empty list')
    return list[Math.floor(next() * list.length)]!
  }
  return {
    next,
    int,
    chance: (probability) => next() < probability,
    pick,
    weighted<T>(list: readonly T[], weight: (item: T) => number): T {
      if (list.length === 0) throw new RangeError('pick from an empty list')
      let total = 0
      for (const item of list) total += weight(item)
      let roll = next() * total
      for (const item of list) {
        roll -= weight(item)
        if (roll < 0) return item
      }
      return list[list.length - 1]!
    },
    normal() {
      // 1 - next() is in (0, 1], so the logarithm is finite.
      return Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next())
    },
    shuffle<T>(list: readonly T[]): T[] {
      const copy = [...list]
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = int(0, i)
        ;[copy[i], copy[j]] = [copy[j]!, copy[i]!]
      }
      return copy
    },
  }
}
