// The "mailbox" for a link from a tapped push. Shared by the service worker (src/sw.ts) and the page: no window, no React.
//
// When the app is in the background, the message the service worker posts can be lost (the page was frozen or reloaded,
// or it is not ready to listen yet). So the service worker first puts the link here; the page takes it when it starts,
// when it becomes visible again and when the message does come. The id keeps the two ways from opening the link twice.

/** A cache of its own: the logout and 401 paths delete `tm-api`, and workbox cleans only `-precache-` caches. */
export const LINK_CACHE = 'tm-link'
/** The one entry's key; a path on the app's origin that is never fetched. */
const LINK_KEY = '/__tm/pending-link'
/** An older link is not followed: the person has moved on since the tap. */
export const PENDING_LINK_TTL_MS = 2 * 60_000

export interface PendingLink {
  url: string
  /** One per tap: the message carries the same id. */
  id: string
  /** When the push was tapped (ms since epoch). */
  at: number
}

/** The part of CacheStorage used here (the tests pass a fake). */
export interface LinkStorage {
  open(name: string): Promise<{
    match(key: string): Promise<{ text(): Promise<string> } | undefined>
    put(key: string, value: Response): Promise<void>
    delete(key: string): Promise<boolean>
  }>
}

/** A stored text back to a link: null when it is not one, or older than the limit. */
export function readPendingLink(text: string, now: number): PendingLink | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const link = value as Partial<PendingLink> | null
  if (!link || typeof link.url !== 'string' || typeof link.id !== 'string' || typeof link.at !== 'number') return null
  if (now - link.at > PENDING_LINK_TTL_MS || link.at - now > PENDING_LINK_TTL_MS) return null
  return { url: link.url, id: link.id, at: link.at }
}

export async function writePendingLink(storage: LinkStorage, link: PendingLink): Promise<void> {
  const cache = await storage.open(LINK_CACHE)
  await cache.put(LINK_KEY, new Response(JSON.stringify(link), { headers: { 'content-type': 'application/json' } }))
}

/** Takes the link out of the mailbox: it is gone afterwards, a stale or broken one too. */
export async function takePendingLink(storage: LinkStorage, now = Date.now()): Promise<PendingLink | null> {
  const cache = await storage.open(LINK_CACHE)
  const stored = await cache.match(LINK_KEY)
  if (!stored) return null
  await cache.delete(LINK_KEY)
  return readPendingLink(await stored.text(), now)
}

/** Clears the mailbox if it still holds this tap's link (the message brought it first). */
export async function dropPendingLink(storage: LinkStorage, id: string): Promise<void> {
  const cache = await storage.open(LINK_CACHE)
  const stored = await cache.match(LINK_KEY)
  if (!stored) return
  const link = readPendingLink(await stored.text(), Date.now())
  if (!link || link.id === id) await cache.delete(LINK_KEY)
}

/** The taps already handled on this page: the first claim of an id wins, a repeat is refused. */
export function createSeenIds(limit = 20) {
  const ids: string[] = []
  return {
    claim(id: string): boolean {
      if (ids.includes(id)) return false
      ids.push(id)
      if (ids.length > limit) ids.shift()
      return true
    },
  }
}
