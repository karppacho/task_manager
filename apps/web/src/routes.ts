// No router: the deep links with a token are the invite, /invite/<token>, and the new password, /password/<token>, under Vite's BASE_URL.

const BASE = import.meta.env.BASE_URL

function appPath(): string {
  const path = window.location.pathname
  return path.startsWith(BASE) ? path.slice(BASE.length) : path.replace(/^\//, '')
}

/** The token of an address like `<kind>/<token>` under the base; null for any other address. */
function tokenAfter(kind: string): string | null {
  const match = new RegExp(`^${kind}/([^/]+)/?$`).exec(appPath())
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

export const inviteTokenFromPath = (): string | null => tokenAfter('invite')

/** /password/<token> — the link an administrator gives to someone who forgot the password (auth/PasswordPage.tsx). */
export const passwordTokenFromPath = (): string | null => tokenAfter('password')

export type RecoveryLink = { kind: 'confirm-email' | 'recover-password'; token: string }

/** Email proofs are fragment-only. A malformed/missing proof stays on its route for the form's invalid-link state. */
export function recoveryLinkFromAddress(address: Pick<Location, 'pathname' | 'hash'> = window.location, base = BASE): RecoveryLink | null {
  const root = `${base.replace(/\/+$/, '')}/`
  if (!address.pathname.startsWith(root)) return null
  const match = /^(confirm-email|recover-password)\/?$/.exec(address.pathname.slice(root.length))
  if (!match) return null
  const params = new URLSearchParams(address.hash.replace(/^#/, ''))
  const token = params.getAll('token').length === 1 && [...params.keys()].every(key => key === 'token') ? params.get('token') ?? '' : ''
  return { kind: match[1] as RecoveryLink['kind'], token }
}

/** /oauth/consent?request=<id> — an AI assistant asks for access (MCP over OAuth). */
export function oauthRequestFromPath(): string | null {
  if (!/^oauth\/consent\/?$/.test(appPath())) return null
  return new URLSearchParams(window.location.search).get('request')
}

/** Leave the invite or new-password page without a reload, so the link is gone from history. */
export function replaceWithHome(): void {
  window.history.replaceState(null, '', BASE)
}

/** The confirmed address belongs to the signed-in user's own profile. The proof leaves browser history. */
export function replaceWithOwnProfile(): void {
  window.history.replaceState(null, '', `${BASE}?s=settings`)
}

// The way past a check page (components/ui.tsx, CheckPageButton) ends at home: GET /api/reopen takes no «where to». The address the
// person left from waits in this tab's sessionStorage — the invite link, the open task, the section — and comes back once the app
// starts at home again.
const RETURN_KEY = 'tm.returnTo'
const RETURN_WITHIN_MS = 10 * 60_000

type Address = Pick<Location, 'pathname' | 'search' | 'hash'>

function tabStorage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** Before leaving for a check page: this address, for placeAfterCheck. */
export function rememberPlace(storage: Pick<Storage, 'setItem'> | null = tabStorage(), address: Address = window.location, now = Date.now()): void {
  try {
    storage?.setItem(RETURN_KEY, JSON.stringify({ path: address.pathname + address.search + address.hash, at: now }))
  } catch {
    // No storage (a private window): the app opens at home.
  }
}

/**
 * Where to go back to once the way past a check page has brought the browser home: once (the note is dropped whatever the answer),
 * within minutes, and only onto the bare home page — a link or a push that opened another address wins. Only a path of this site.
 */
export function placeAfterCheck(
  storage: Pick<Storage, 'getItem' | 'removeItem'> | null = tabStorage(),
  address: Address = window.location,
  now = Date.now(),
): string | null {
  let saved: string | null = null
  try {
    saved = storage?.getItem(RETURN_KEY) ?? null
    storage?.removeItem(RETURN_KEY)
  } catch {
    return null
  }
  if (!saved || address.pathname !== BASE || address.search || address.hash) return null
  try {
    const { path, at } = JSON.parse(saved) as { path?: unknown; at?: unknown }
    const fresh = typeof at === 'number' && now >= at && now - at < RETURN_WITHIN_MS
    const ours = typeof path === 'string' && path.startsWith('/') && !/^\/[/\\]/.test(path)
    return fresh && ours && path !== BASE ? path : null
  } catch {
    return null
  }
}

/** At start, before anything reads the address: back where the person was before the check page. */
export function returnAfterCheck(): void {
  const path = placeAfterCheck()
  if (!path) return
  try {
    window.history.replaceState(null, '', path)
  } catch {
    // Not an address of this site: stay at home.
  }
}

/** «Выйти»: the place kept for a way past a check page goes too, so the next person to sign in in this tab is not sent to it. */
export function forgetPlace(storage: Pick<Storage, 'removeItem'> | null = tabStorage()): void {
  try {
    storage?.removeItem(RETURN_KEY)
  } catch {
    // No storage: nothing was kept.
  }
}
