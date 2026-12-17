import { describe, expect, it } from 'vitest'
import {
  createSeenIds,
  dropPendingLink,
  LINK_CACHE,
  PENDING_LINK_TTL_MS,
  readPendingLink,
  takePendingLink,
  writePendingLink,
  type LinkStorage,
} from './pendingLink'

/** Cache Storage as plain maps of text. */
function fakeCaches() {
  const stores = new Map<string, Map<string, string>>()
  const storage: LinkStorage = {
    async open(name) {
      const store = stores.get(name) ?? new Map<string, string>()
      stores.set(name, store)
      return {
        async match(key) {
          const text = store.get(key)
          return text === undefined ? undefined : { text: async () => text }
        },
        async put(key, value) {
          store.set(key, await value.text())
        },
        async delete(key) {
          return store.delete(key)
        },
      }
    },
  }
  const size = () => stores.get(LINK_CACHE)?.size ?? 0
  return { storage, stores, size }
}

const NOW = 1_800_000_000_000
const link = (at = NOW, id = 'tap-1') => ({ url: 'https://host/?task=t1', id, at })

describe('the push link mailbox', () => {
  it('gives a fresh link once, then is empty', async () => {
    const { storage, size } = fakeCaches()
    await writePendingLink(storage, link())
    expect(size()).toBe(1)
    expect(await takePendingLink(storage, NOW + 5_000)).toEqual(link())
    expect(size()).toBe(0)
    expect(await takePendingLink(storage, NOW + 6_000)).toBeNull()
  })

  it('throws away a link older than two minutes or a broken entry, without following it', async () => {
    const { storage, size } = fakeCaches()
    await writePendingLink(storage, link())
    expect(await takePendingLink(storage, NOW + PENDING_LINK_TTL_MS + 1)).toBeNull()
    expect(size()).toBe(0)
    expect(readPendingLink('not json', NOW)).toBeNull()
    expect(readPendingLink(JSON.stringify({ url: 'x', id: 7, at: NOW }), NOW)).toBeNull()
    expect(readPendingLink(JSON.stringify(link()), NOW + PENDING_LINK_TTL_MS)).toEqual(link())
  })

  it('a message that came first clears only its own tap from the mailbox', async () => {
    const { storage, size } = fakeCaches()
    await writePendingLink(storage, link(Date.now(), 'tap-2'))
    await dropPendingLink(storage, 'tap-1')
    expect(size()).toBe(1)
    await dropPendingLink(storage, 'tap-2')
    expect(size()).toBe(0)
  })

  it('lets each tap be handled once, remembering the last twenty', () => {
    const seen = createSeenIds()
    expect(seen.claim('a')).toBe(true)
    expect(seen.claim('a')).toBe(false)
    for (let i = 0; i < 20; i++) seen.claim(`x${i}`)
    // 'a' has dropped out of the memory by now.
    expect(seen.claim('a')).toBe(true)
  })
})
