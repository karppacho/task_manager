// Shared by the service worker (src/sw.ts) and the page.

/** Cache with the last GET /api/workspace and /api/auth/me answers (offline mode). */
export const API_CACHE = 'tm-api'
/** Header the service worker stamps on cached API answers: when they came from the network (ISO). */
export const CACHED_AT_HEADER = 'x-tm-cached-at'
/** The API is mounted at /api on the app's origin regardless of Vite's base (see api/http.ts). */
export const WORKSPACE_PATH = '/api/workspace'
export const ME_PATH = '/api/auth/me'
/** Only these requests can legitimately fail authentication without ending an existing session. */
export const PUBLIC_AUTH = /^\/api\/(auth\/(login|verify|password\/[^/]+|password-recovery\/(request|inspect|confirm))|invites\/[^/]+(\/accept)?)$/
/** Public network-only endpoints stay available after logout, especially the tunnel's top-level recovery navigation. */
export function isProtectedApi(pathname: string): boolean {
  return pathname.startsWith('/api/') && !PUBLIC_AUTH.test(pathname) && pathname !== '/api/reopen' && pathname !== '/api/health' && pathname !== '/api/oauth/authorize'
}
export const SESSION_ENDED = 'TM_SESSION_ENDED'
export const SNAPSHOT_UPDATED = 'TM_SNAPSHOT_UPDATED'
export const CONTENT_INVALIDATE = 'TM_CONTENT_INVALIDATE'
export const CONTENT_INVALIDATED = 'TM_CONTENT_INVALIDATED'
/** An old worker request was superseded by another session, rather than rejected by the server for the current one. */
export const SESSION_STALE_HEADER = 'x-tm-session-stale'
export const SESSION_EPOCH_HEADER = 'x-tm-session-epoch'
export const SESSION_STATE = 'TM_SESSION_STATE'
export const AUTH_BEGIN = 'TM_AUTH_BEGIN'
export const AUTH_FINISHED = 'TM_AUTH_FINISHED'
/** The own-password response owner has consumed its result and may release the exchange. */
export const AUTH_EFFECT_COMPLETE = 'TM_AUTH_EFFECT_COMPLETE'
export const AUTH_PAUSE_HEADER = 'x-tm-auth-pause'
export const AUTH_BOOTSTRAP = 'TM_AUTH_BOOTSTRAP'
export const AUTH_CANCEL = 'TM_AUTH_CANCEL'
export interface AuthAdmission {
  owner: string
  epoch: string
  phase: 'prepared' | 'dispatched' | 'in-doubt'
  /** Prepared deadline only. A dispatched owner holds the cookie mutex; in-doubt has no lease expiry. */
  expiresAt: number
}
export interface SessionState {
  epoch: string
  ended: boolean
  expired: boolean
  /** The active epoch ended by this state, used only to finish that epoch's best-effort logout. */
  previousEpoch?: string
  authIds?: string[]
  authStarted?: string[]
  authOwner?: string
  bootstrap?: boolean
  protocol?: number
  /** Response-only capability: this owner holds own-password delivery until the page's ACK. */
  ownPasswordEffectProtocol?: 1
  /** Personal snapshot content changed within this epoch; this never changes authentication. */
  contentRevision?: number
  /** Accepted offline owner, distinct from the admission ID in authOwner. */
  userId?: string
  /** Stable server web-session family; never an access/refresh token. */
  sessionId?: string
  /** Changes credentials within one epoch without invalidating private requests or sockets. */
  credentialRevision?: number
  /** Origin-wide cookie barrier; each owner may remove only its own admission IDs. */
  authEntries?: Record<string, AuthAdmission>
}
export function isSessionState(value: unknown): value is SessionState {
  if (typeof value !== 'object' || value === null) return false
  const state = value as Partial<SessionState>
  return typeof state.epoch === 'string' && state.epoch.length > 0 && typeof state.ended === 'boolean' && typeof state.expired === 'boolean'
}
/** Versioned replies are required before reconciling shared auth owners or admitting private reads. */
export function isCompatibleSessionState(value: unknown): value is SessionState & { authIds: string[] } {
  return isSessionState(value) && value.protocol === 2 && Array.isArray(value.authIds) && value.authIds.every((id) => typeof id === 'string')
}
export const newSessionEpoch = (): string => globalThis.crypto.randomUUID()

/**
 * The POSTs that change who the cached data belongs to (sign-in, sign-out, the invitation, the new password): the service worker
 * drops its API cache after them. A forgotten route here leaves the previous person's data readable offline.
 */
export const SESSION_CHANGE = /^\/api\/(auth\/(login|verify|logout|logout-all|own-password|password\/[^/]+|password-recovery\/confirm)|invites\/[^/]+\/accept)$/
/** Of those, the ones that start a new session: this device's push subscription is handed to the new user. */
export const SESSION_START = /^\/api\/(auth\/(verify|password\/[^/]+|password-recovery\/confirm)|invites\/[^/]+\/accept)$/

/** A proxy's200 HTML or an incomplete JSON answer does not confirm a new authenticated identity. */
export function hasSessionIdentity(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('me' in body)) return false
  const me = body.me
  return typeof me === 'object' && me !== null && 'id' in me && typeof me.id === 'string' && me.id.length > 0
}

export async function confirmsSessionStart(response: Response): Promise<boolean> {
  if (!response.ok || !(response.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) return false
  try { return hasSessionIdentity(await response.clone().json()) } catch { return false }
}

/**
 * Whether an answer may be kept for offline reading: the server's own, 200 with JSON. A check page of a tunnel, proxy or CDN answers
 * 200 with HTML (Tuna's «Требуется подтверждение»): kept, it would come back offline as the workspace or «who am I».
 */
export function isOfflineCacheable(response: Pick<Response, 'status' | 'headers'>): boolean {
  return response.status === 200 && (response.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')
}

/**
 * Web push payload (JSON) the server sends and the service worker shows.
 * `url` is a path inside the app ('/' = home), resolved against the app's base; `tag` replaces an
 * earlier notification with the same tag (and still rings).
 */
export interface PushPayload {
  title: string
  body: string
  url?: string
  tag?: string
  /** Unread notifications for the number on the app icon. */
  badge?: number
}

/** VAPID public key (base64url) → bytes for PushManager.subscribe. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

export function bytesToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) return ''
  let raw = ''
  for (const byte of new Uint8Array(buffer)) raw += String.fromCharCode(byte)
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
