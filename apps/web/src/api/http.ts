import { API_ERROR_CODES, type ApiError, type ApiErrorCode } from '@task-manager/shared/model'
import { AUTH_PAUSE_HEADER, hasSessionIdentity, isProtectedApi, SESSION_CHANGE, SESSION_EPOCH_HEADER, SESSION_START, SESSION_STALE_HEADER } from '../pwa/shared'
import { cancelAuthPause, completeAuthPause, endSession, isCurrentSession, onSessionEnded, prepareAuthPause, sessionEnded, sessionEpoch, sessionRevision, startSession, supportsOwnPasswordEffect, synchronizeSession } from '../pwa/session'
import { authPaused } from '../pwa/authPause'
import { rememberWorkspaceResponse } from '../pwa/freshness'
import { contentGeneration, contentReady } from '../personalData'
import { sessionFetch } from '../pwa/sessionTransport'
import { AUTH_RECOVERY_HEADER, REPLAYABLE_BODY_HEADER, isAuthFailure } from '../pwa/cookieExchange'
import { ReadGate, retryAfterMs } from '../pwa/readGate'
import { connectivityRunId, recordConnectivity } from '../pwa/connectivityDiagnostics'
import { CACHED_AT_HEADER } from '../pwa/shared'
import { supportsBackgroundDiagnostics } from '../pwa/sessionTransport'

/** Non-2xx answer from the server, carrying the contract's ApiError body. */
export class ApiRequestError extends Error {
  readonly status: number
  readonly body: ApiError

  constructor(status: number, body: ApiError) {
    super(body.message ?? body.error)
    this.name = 'ApiRequestError'
    this.status = status
    this.body = body
  }

  get code(): ApiErrorCode {
    return this.body.error
  }
}

/** A local worker refusal did not reach the server and cannot confirm a remote logout. */
export class UnconfirmedSessionError extends ApiRequestError {
  constructor() { super(401, { error: 'unauthorized' }); this.name = 'UnconfirmedSessionError' }
}

export class SessionUpdateRequiredError extends ApiRequestError {
  constructor() { super(503, { error: 'unavailable', message: 'Обновите приложение перед сменой пароля. Затем откройте настройки снова.' }); this.name = 'SessionUpdateRequiredError' }
}

/** A tunnel or proxy answered 502–504 itself, without our JSON: the server is down or restarting. */
export class ServerUnavailableError extends ApiRequestError {
  constructor(status: number) {
    super(status, { error: 'internal' })
    this.name = 'ServerUnavailableError'
  }
}

/**
 * A 2xx page that is not our JSON: a tunnel, proxy or CDN answered with a check page of its own, and the request never reached
 * the server (Tuna's «Требуется подтверждение» answers every request of a browser without its cookie with 200 HTML).
 */
export class ForeignAnswerError extends ApiRequestError {
  constructor(status: number) {
    super(status, { error: 'internal' })
    this.name = 'ForeignAnswerError'
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

// The server mounts every route under /api; the dev server proxies it to the same origin.
const API_ROOT = '/api'

/**
 * The way past a check page that answered instead of the server: GET /api/reopen sends home (server app.ts). A navigation to /api/*
 * goes past the service worker to the network, so the browser shows that page itself, and once it lets the browser through, the app
 * opens again with the same session.
 */
export const REOPEN_URL = `${API_ROOT}/reopen`

let unwatchUnauthorized: (() => void) | undefined

export function setUnauthorizedHandler(handler: ((expired: boolean) => void) | null): void {
  unwatchUnauthorized?.()
  unwatchUnauthorized = handler ? onSessionEnded(handler) : undefined
}

interface RequestOptions<T> { signal?: AbortSignal; onResponse?(answer: T): void; background?: boolean; readVersion?: number }
const reads = new ReadGate(() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
onSessionEnded(() => reads.clear(new ApiRequestError(401, { error: 'unauthorized' })))
const readKey = (path: string) => `${sessionEpoch()}|${path}`
function diagnosticRoute(path: string): 'workspace' | 'unread' | 'notifications' | 'attention' | 'chat' | 'other' {
  if (path === '/workspace') return 'workspace'
  if (path.includes('/attention')) return 'attention'
  if (path.startsWith('/notifications')) return 'notifications'
  if (path.includes('/unread')) return 'unread'
  if (path.startsWith('/chats') || path.startsWith('/chat')) return 'chat'
  return 'other'
}
export function request<T>(method: Method, path: string, body?: unknown, options: RequestOptions<T> = {}): Promise<T> {
  if (method === 'GET' && isProtectedApi((API_ROOT + path).split('?')[0]!) && !path.startsWith('/auth/')) {
    const key = readKey(path)
    const version = `${sessionRevision()}|${contentGeneration()}|${options.readVersion ?? ''}`
    return reads.run(key, version, signal => performRequest<T>(method, path, body, { ...options, signal }), options.signal)
  }
  return performRequest<T>(method, path, body, options)
}
async function performRequest<T>(method: Method, path: string, body?: unknown, options: RequestOptions<T> = {}): Promise<T> {
  const pathname = (API_ROOT + path).split('?')[0]!
  const background = options.background === true && method === 'POST' && pathname === '/api/diagnostics'
  const diagnosticRevision = sessionRevision()
  const diagnosticEpoch = sessionEpoch()
  if (background && !await supportsBackgroundDiagnostics()) throw new TypeError('Диагностика недоступна в текущем worker.')
  const protectedRequest = isProtectedApi(pathname)
  const logout = method === 'POST' && /^\/api\/auth\/logout(-all)?$/.test(pathname)
  const ownPassword = method === 'POST' && pathname === '/api/auth/own-password'
  const entryRevision = sessionRevision()
  const entryEpoch = sessionEpoch()
  // Check before creating an admission: legacy workers cannot ACK this protected auth effect.
  if (ownPassword && !await supportsOwnPasswordEffect()) throw new SessionUpdateRequiredError()
  if (!logout && !background) await synchronizeSession()
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (method === 'POST' && (SESSION_START.test(pathname) || ownPassword) && entryEpoch && sessionRevision() !== entryRevision) {
    throw new ApiRequestError(401, { error: 'unauthorized' })
  }
  const epoch = sessionEpoch()
  if (protectedRequest && !logout && sessionEnded()) throw new ApiRequestError(401, { error: 'unauthorized' })
  if (protectedRequest && !logout && authPaused(epoch)) throw new ApiRequestError(503, { error: 'internal', message: 'Обновляется вход. Повторите запрос.' })
  const authority = sessionRevision().split('|')[0]!
  const pauseId = method === 'POST' && (SESSION_START.test(pathname) || ownPassword) ? await prepareAuthPause(epoch) : undefined
  const revision = sessionRevision()
  // This effect owns its pause; every other protected request still uses the complete revision fence.
  const current = () => ownPassword
    ? !sessionEnded() && sessionEpoch() === epoch && sessionRevision().split('|')[0] === authority
    : isCurrentSession(revision)
  const contentRead = protectedRequest && pathname !== '/api/auth/me' && (method === 'GET' || method === 'POST' && pathname === '/api/tasks/by-ids')
  if (contentRead) await contentReady()
  const content = contentGeneration()
  const headers: Record<string, string> = { Accept: 'application/json' }
  headers['x-tm-page-run'] = connectivityRunId()
  if (background) headers['x-tm-diagnostics-only'] = '1'
  if (epoch) headers[SESSION_EPOCH_HEADER] = epoch
  if (pauseId) headers[AUTH_PAUSE_HEADER] = pauseId
  // A file goes as multipart (the browser sets the boundary); anything else as JSON.
  const multipart = body instanceof FormData
  // No Content-Type without a body: the server rejects an empty JSON body.
  if (body !== undefined && !multipart) headers['Content-Type'] = 'application/json'
  if (body !== undefined) headers[REPLAYABLE_BODY_HEADER] = '1'

  const startedAt = Date.now()
  const observable = !pathname.startsWith('/api/auth/') && pathname !== '/api/diagnostics'
  try {
    if (background && (!isCurrentSession(diagnosticRevision) || diagnosticEpoch !== sessionEpoch() || sessionEnded())) throw new DOMException('Aborted', 'AbortError')
    const init: RequestInit = {
      method,
      credentials: 'same-origin',
      headers,
      signal: options.signal,
      body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    }
    const response = protectedRequest || method === 'POST' && SESSION_CHANGE.test(pathname)
      ? await sessionFetch(new Request(new URL(API_ROOT + path, typeof location === 'undefined' ? 'https://tasks.test' : location.origin), init))
      : await fetch(API_ROOT + path, init)

    if (protectedRequest && !logout && !background && response.status === 401 && !response.headers.has(SESSION_STALE_HEADER) && response.headers.get(AUTH_RECOVERY_HEADER) !== 'not-repeated' && await isAuthFailure(response) && current()) endSession(true, true, epoch)
    const text = await response.text()
    if (method === 'GET' && (response.status === 429 || response.status === 503)) reads.defer(readKey(path), retryAfterMs(response.headers.get('Retry-After')))
    if (observable) {
      const id = response.headers.get('X-Request-Id')
      recordConnectivity('http.done', { route: diagnosticRoute(path.split('?')[0]!), status: response.status, durationMs: Date.now() - startedAt,
        source: response.headers.has(CACHED_AT_HEADER) ? 'cache' : 'network', ...(id && /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? { requestId: id } : {}) })
    }
    if (logout && response.status === 401 && response.headers.has(SESSION_STALE_HEADER)) throw new UnconfirmedSessionError()
    // An old request must never put personal data back after revocation or a new sign-in.
    if (protectedRequest && !logout && !current()) throw new ApiRequestError(401, { error: 'unauthorized' })
    if (contentRead && content !== contentGeneration()) throw new ApiRequestError(409, { error: 'conflict', message: 'Данные обновились. Повторите запрос.' })
    const answer = parseApiAnswer(response.status, response.headers.get('Content-Type'), text) as T
    if (method === 'POST' && SESSION_START.test(pathname) && !hasSessionIdentity(answer)) throw new ForeignAnswerError(response.status)
    if (method === 'POST' && SESSION_START.test(pathname) && hasSessionIdentity(answer)) {
      const responseEpoch = response.headers.get(SESSION_EPOCH_HEADER) ?? undefined
      const accepted = await startSession(responseEpoch, revision)
      if (!accepted) {
        if (pauseId) cancelAuthPause(pauseId, responseEpoch)
        throw new ApiRequestError(401, { error: 'unauthorized' })
      }
    }
    if (logout && isCurrentSession(revision)) endSession(false, true, epoch)
    if (method === 'GET' && pathname === '/api/workspace') rememberWorkspaceResponse(answer, response)
    // A public operation outcome is delivered before ACK releases live/probes and the owned pause.
    if (ownPassword) options.onResponse?.(answer)
    return answer
  } catch (error) {
    if (observable) recordConnectivity('http.error', { route: diagnosticRoute(path.split('?')[0]!), durationMs: Date.now() - startedAt,
      reason: options.signal?.aborted ? (options.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'abort') : 'transport' })
    throw error
  } finally { if (pauseId) await completeAuthPause(pauseId, epoch, ownPassword) }
}

/**
 * The data of an answer, or its error: one rule for `request` (fetch) and uploads (XHR). 204 gives undefined and an empty 2xx body
 * null — `request<void>` calls stand on them. Any other 2xx body must be our JSON: the server sends nothing else to these calls.
 */
export function parseApiAnswer(status: number, contentType: string | null, text: string): unknown {
  if (status === 204) return undefined
  const data = parseJson(text)
  if (status < 200 || status > 299) throw apiRequestError(status, data ?? null)
  if (!text) return null
  if (data === undefined || !contentType?.toLowerCase().includes('json')) throw new ForeignAnswerError(status)
  return data
}

/** The body as JSON; undefined when it is empty or not JSON (JSON itself never parses to undefined). */
export function parseJson(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function isApiError(data: unknown): data is ApiError {
  if (typeof data !== 'object' || data === null) return false
  const code = (data as { error?: unknown }).error
  return typeof code === 'string' && (API_ERROR_CODES as readonly string[]).includes(code)
}

const BY_STATUS: Record<number, ApiErrorCode> = {
  400: 'validation',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  410: 'invite_invalid',
  429: 'throttled',
}

const SERVER_DOWN = new Set([502, 503, 504])

/** The error of a non-2xx answer. Proxies and crashes may answer without an ApiError body; then the status decides. */
export function apiRequestError(status: number, data: unknown): ApiRequestError {
  if (isApiError(data)) return new ApiRequestError(status, data)
  if (SERVER_DOWN.has(status)) return new ServerUnavailableError(status)
  return new ApiRequestError(status, { error: BY_STATUS[status] ?? 'internal' })
}
