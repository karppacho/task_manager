import { describe, expect, it } from 'vitest'
import { forgetPlace, placeAfterCheck, rememberPlace } from './routes'

// «Выйти» takes the place kept for a way past a check page (tm.returnTo) with it: the next person to sign in in this tab is not sent there.

function tabStorage() {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => void entries.set(key, value),
    removeItem: (key: string) => void entries.delete(key),
  }
}

const task = { pathname: '/', search: '?task=T-1', hash: '' }
const home = { pathname: '/', search: '', hash: '' }

describe('forgetPlace', () => {
  it('drops the saved place, so the app starts at home for whoever signs in next', () => {
    // What it protects against: the place comes back once the app starts at home.
    const kept = tabStorage()
    rememberPlace(kept, task, 1_000)
    expect(placeAfterCheck(kept, home, 2_000)).toBe('/?task=T-1')

    const left = tabStorage()
    rememberPlace(left, task, 1_000)
    forgetPlace(left)
    expect(left.entries.size).toBe(0)
    expect(placeAfterCheck(left, home, 2_000)).toBeNull()
  })

  it('does nothing when no place was saved, without a storage, or when the storage refuses', () => {
    expect(() => forgetPlace(tabStorage())).not.toThrow()
    expect(() => forgetPlace(null)).not.toThrow()
    expect(() =>
      forgetPlace({
        removeItem: () => {
          throw new Error('blocked')
        },
      }),
    ).not.toThrow()
  })
})
