import { AUTH_COOKIE_STATE_HEADER, AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'

/** Shared by every window and worker on this origin, including the first uncontrolled window. */
export const COOKIE_EXCHANGE_LOCK = 'tm-auth-cookie-exchange-v1'
export const SESSION_JOURNAL_LOCK = 'tm-auth-session-journal-v1'
export const AUTH_RECOVERY_HEADER = 'x-tm-auth-recovery'
export const REPLAYABLE_BODY_HEADER = 'x-tm-replayable-body'
export const CREDENTIAL_REVISION_HEADER = 'x-tm-credential-revision'
export const AUTH_CHECK_PATH = '/api/auth/me?tm-session-check=1'
export const AUTH_EXCHANGE = 'TM_AUTH_EXCHANGE'
export const AUTH_PROBE = 'TM_AUTH_PROBE'
export const AUTH_RPC_ABORT = 'TM_AUTH_RPC_ABORT'

export function hasCookieLocks(): boolean {
  return typeof navigator !== 'undefined' && Boolean(navigator.locks?.request)
}

export function originLock<T>(name: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!hasCookieLocks()) return Promise.reject(new TypeError('Не удалось безопасно обновить вход. Обновите браузер и повторите попытку.'))
  return navigator.locks.request(name, { mode: 'exclusive', ...(signal ? { signal } : {}) }, work)
}

/** A busy lock is proof of a live cookie exchange; its durable dispatched admission must survive reconciliation. */
export function availableOriginLock<T>(name: string, work: () => Promise<T>): Promise<{ acquired: boolean; value?: T }> {
  if (!hasCookieLocks()) return Promise.resolve({ acquired: false })
  return navigator.locks.request(name, { mode: 'exclusive', ifAvailable: true }, async (lock) =>
    lock ? { acquired: true, value: await work() } : { acquired: false })
}

/** No deadline race: the lock stays held until the real fetch AND body stop using the cookie jar. */
export async function completeExchange(fetcher: typeof fetch, request: Request, timeout: number): Promise<Response> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (request.signal.aborted) abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, timeout)
  try {
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
    const response = await fetcher(new Request(request, { signal: controller.signal }))
    if (response.status === 0) return response
    const body = await response.blob()
    if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
    return new Response([204, 205, 304].includes(response.status) ? null : body, {
      status: response.status, statusText: response.statusText, headers: response.headers,
    })
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', abort)
  }
}

export function hasReplayableBody(request: Request): boolean {
  // WebKit 27.2 cannot send a marked request if its body stream was accessed before cloning it.
  return request.headers.get(REPLAYABLE_BODY_HEADER) === '1' || request.body === null
}

export function canRepeatAfter401(request: Request, response: Response): boolean {
  if (request.signal.aborted) return false
  if (request.method === 'GET' || request.method === 'HEAD') return true
  if (!hasReplayableBody(request)) return false
  const path = new URL(request.url).pathname
  if (request.method === 'POST' && path === '/api/tasks/by-ids') return true
  if (response.headers.get(AUTH_NOT_EXECUTED_HEADER) === '1') return true
  return request.method === 'POST' && /^\/api\/tasks\/[^/]+\/attachments$/.test(path) && Boolean(request.headers.get('X-Upload-Id'))
}

export function recoveryResponse(response: Response, value = 'handled'): Response {
  if (response.status === 0) return response
  const headers = new Headers(response.headers)
  headers.set(AUTH_RECOVERY_HEADER, value)
  return new Response([204, 205, 304].includes(response.status) ? null : response.body, { status: response.status, statusText: response.statusText, headers })
}

export function recoveryUnavailable(): Response {
  return recoveryResponse(new Response('{"error":"internal","message":"Не удалось обновить вход. Повторите запрос."}', {
    status: 503, headers: { 'Content-Type': 'application/json' },
  }), 'unavailable')
}

/** Proxies and partial/foreign bodies cannot prove that our server revoked the accepted identity. */
export async function isAuthFailure(response: Response): Promise<boolean> {
  if (response.status !== 401 || !(response.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) return false
  const body: unknown = await response.clone().json().catch(() => null)
  return Boolean(body && typeof body === 'object' && 'error' in body && body.error === 'unauthorized')
}

/** A complete server error and its authoritative proof are both required to release a dispatched sign-in. */
export async function confirmsUnchangedCookies(response: Response): Promise<boolean> {
  if (response.ok || response.headers.get(AUTH_COOKIE_STATE_HEADER) !== 'unchanged' ||
    !(response.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) return false
  const body: unknown = await response.clone().json().catch(() => null)
  return Boolean(body && typeof body === 'object' && 'error' in body && typeof body.error === 'string')
}
