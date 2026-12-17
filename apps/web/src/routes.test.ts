import { afterEach, describe, expect, it, vi } from 'vitest'
import { inviteTokenFromPath, passwordTokenFromPath, placeAfterCheck, recoveryLinkFromAddress, rememberPlace, replaceWithOwnProfile } from './routes'

/** This tab's sessionStorage, as far as the way past a check page uses it. */
function tab() {
  const items = new Map<string, string>()
  return {
    items,
    setItem: (key: string, value: string) => void items.set(key, value),
    getItem: (key: string) => items.get(key) ?? null,
    removeItem: (key: string) => void items.delete(key),
  }
}

const at = (path: string) => {
  const url = new URL(path, 'https://tasks.example.test')
  return { pathname: url.pathname, search: url.search, hash: url.hash }
}

const NOW = Date.parse('2026-11-03T17:00:00Z')

describe('back where the person was after a check page', () => {
  it('brings back the invite link, the open task and the section once the app starts at home', () => {
    for (const path of ['/invite/abc-123', '/password/abc-123', '/?s=people&task=t1', '/oauth/consent?request=r1', '/confirm-email#token=proof', '/recover-password#token=proof']) {
      const storage = tab()
      rememberPlace(storage, at(path), NOW)
      expect(placeAfterCheck(storage, at('/'), NOW + 60_000)).toBe(path)
    }
  })

  it('does it once: the note is gone after the start, whatever the answer', () => {
    const storage = tab()
    rememberPlace(storage, at('/?s=chats'), NOW)
    expect(placeAfterCheck(storage, at('/'), NOW + 1000)).toBe('/?s=chats')
    expect(placeAfterCheck(storage, at('/'), NOW + 2000)).toBeNull()

    rememberPlace(storage, at('/?s=chats'), NOW)
    expect(placeAfterCheck(storage, at('/?task=t9'), NOW + 1000)).toBeNull()
    expect(storage.items.size).toBe(0)
  })

  it('lets another address win: a link or a push that opened the app elsewhere', () => {
    const storage = tab()
    for (const start of ['/?task=t9', '/invite/other', '/#top']) {
      rememberPlace(storage, at('/?s=people'), NOW)
      expect(placeAfterCheck(storage, at(start), NOW + 1000)).toBeNull()
    }
  })

  it('forgets an old note and anything that is not a path of this site', () => {
    const storage = tab()
    rememberPlace(storage, at('/?s=people'), NOW)
    expect(placeAfterCheck(storage, at('/'), NOW + 11 * 60_000)).toBeNull()

    for (const path of ['//evil.example/x', '/\\evil.example', 'https://evil.example/', '/']) {
      storage.setItem('tm.returnTo', JSON.stringify({ path, at: NOW }))
      expect(placeAfterCheck(storage, at('/'), NOW + 1000)).toBeNull()
    }
    storage.setItem('tm.returnTo', '{not json')
    expect(placeAfterCheck(storage, at('/'), NOW)).toBeNull()
  })

  it('works without storage (a private window): the app just opens at home', () => {
    const broken = {
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
      getItem: () => {
        throw new Error('SecurityError')
      },
      removeItem: () => {},
    }
    expect(() => rememberPlace(broken, at('/?s=people'), NOW)).not.toThrow()
    expect(placeAfterCheck(broken, at('/'), NOW)).toBeNull()
    expect(placeAfterCheck(null, at('/'), NOW)).toBeNull()
  })
})

describe('fragment-only recovery links', () => {
  afterEach(() => vi.unstubAllGlobals())
  const proof = 'a'.repeat(43)
  it('reads only exact confirmation/recovery routes under the application BASE, including a trailing slash', () => {
    for (const base of ['/', '/tasks/', '/tasks']) for (const kind of ['confirm-email', 'recover-password'] as const) {
      const prefix = `${base.replace(/\/+$/, '')}/`
      for (const ending of ['', '/']) expect(recoveryLinkFromAddress(at(`${prefix}${kind}${ending}#token=${proof}`), base)).toEqual({ kind, token: proof })
    }
    expect(recoveryLinkFromAddress(at(`/confirm-email#token=${proof}`), '/tasks/')).toBeNull()
    for (const path of ['/confirm-emails', '/x/confirm-email', '/confirm-email/proof', '/recover-password/proof', '/recover-password/x/y', '/oauth/consent', '/password/proof', '/invite/proof']) {
      expect(recoveryLinkFromAddress(at(`${path}#token=${proof}`), '/')).toBeNull()
    }
  })
  it('never falls back to query/path tokens and leaves bad proofs on the invalid-link route', () => {
    for (const kind of ['confirm-email', 'recover-password'] as const) {
      for (const tail of ['', `?token=${proof}`, '#token=', `#token=${proof}&token=other`, `#other=${proof}`, `#token=${proof}&extra=1`]) {
        expect(recoveryLinkFromAddress(at(`/${kind}${tail}`), '/')).toEqual({ kind, token: '' })
      }
      expect(recoveryLinkFromAddress(at(`/${kind}?token=query-secret#token=${proof}`), '/')).toEqual({ kind, token: proof })
      expect(recoveryLinkFromAddress(at(`/${kind}#token=%25invalid`), '/')).toEqual({ kind, token: '%invalid' })
    }
  })
  it('removes the proof when returning to the own profile', () => {
    const replaceState = vi.fn()
    vi.stubGlobal('window', { history: { replaceState } })
    replaceWithOwnProfile()
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/?s=settings')
  })
})

describe('the addresses that carry a token', () => {
  const visit = (pathname: string) => vi.stubGlobal('window', { location: { pathname, search: '', hash: '' } })
  afterEach(() => vi.unstubAllGlobals())

  it('reads the token of the invitation and of the new password, each from its own address only', () => {
    visit('/invite/abc-123')
    expect([inviteTokenFromPath(), passwordTokenFromPath()]).toEqual(['abc-123', null])
    visit('/password/xyz_789')
    expect([inviteTokenFromPath(), passwordTokenFromPath()]).toEqual([null, 'xyz_789'])
    visit('/password/xyz_789/')
    expect(passwordTokenFromPath()).toBe('xyz_789')
  })

  it('takes nothing else for a token: no token, a longer path, another word, the home page', () => {
    for (const path of ['/', '/password', '/password/', '/password/a/b', '/passwords/abc', '/x/password/abc', '/oauth/consent', '/invite/']) {
      visit(path)
      expect(passwordTokenFromPath(), path).toBeNull()
    }
    visit('/password/abc')
    expect(inviteTokenFromPath()).toBeNull()
  })

  it('decodes the token, and keeps one that does not decode as it is', () => {
    visit('/password/a%20b')
    expect(passwordTokenFromPath()).toBe('a b')
    visit('/password/%E0%A4%A')
    expect(passwordTokenFromPath()).toBe('%E0%A4%A')
  })
})
