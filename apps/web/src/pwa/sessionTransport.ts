import { OfflineApi } from './offlineApi'
import { AUTH_PAUSE_HEADER, SESSION_CHANGE, SESSION_EPOCH_HEADER, SESSION_START, SESSION_STALE_HEADER, isSessionState, type SessionState } from './shared'
import { AUTH_EXCHANGE, AUTH_PROBE, AUTH_RPC_ABORT, CREDENTIAL_REVISION_HEADER } from './cookieExchange'

export interface RequestEnvelope {
  url: string
  method: string
  headers: [string, string][]
  body?: Blob
}
export interface ResponseEnvelope {
  status: number
  statusText: string
  headers: [string, string][]
  body: Blob
}
interface RpcReply { response?: ResponseEnvelope; error?: { name: string; message: string } }
const diagnosticCapabilities = new WeakMap<ServiceWorker, Promise<boolean>>()
/** Old installed workers must not refresh credentials just to deliver a background journal. */
export async function supportsBackgroundDiagnostics(): Promise<boolean> {
  const worker = await activeSessionWorker()
  if (!worker) return true
  let supported = diagnosticCapabilities.get(worker)
  if (!supported) {
    supported = new Promise<boolean>(resolve => {
      const channel = new MessageChannel()
      const finish = (value: boolean) => { clearTimeout(timer); channel.port1.close(); resolve(value) }
      const timer = setTimeout(() => finish(false), 250)
      channel.port1.onmessage = event => finish(event.data?.diagnosticsWithoutRefresh === true)
      try { worker.postMessage({ type: 'CONNECTIVITY_CAPABILITIES' }, [channel.port2]) } catch { finish(false) }
    })
    diagnosticCapabilities.set(worker, supported)
  }
  return supported
}

export async function activeSessionWorker(): Promise<ServiceWorker | null> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null
  if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller
  return (await navigator.serviceWorker.getRegistration?.())?.active ?? null
}

let native: { storage: CacheStorage; api: OfflineApi } | undefined
let nativeListener: ((epoch: string, state: SessionState) => void) | undefined
export function onNativeSessionEnded(listener: (epoch: string, state: SessionState) => void): void { nativeListener = listener }

/** The fallback reuses exactly the worker coordinator; there is no second refresh implementation. */
export function nativeSessionOwner(): OfflineApi {
  if (typeof caches === 'undefined' || typeof caches.open !== 'function') throw new TypeError('Не удалось проверить состояние сеанса. Обновите приложение и повторите попытку.')
  let initial: unknown
  try { initial = JSON.parse(localStorage.getItem('tm-session-state') ?? 'null') } catch { /* No page identity to migrate. */ }
  if (!native || native.storage !== caches) native = {
    storage: caches,
    api: new OfflineApi(caches, (input, init) => fetch(input, init), async (epoch, state) => { nativeListener?.(epoch, state) }, async () => {}, undefined, isSessionState(initial) ? initial : undefined),
  }
  return native.api
}

export async function nativeSessionState(): Promise<SessionState | null> {
  if (typeof caches === 'undefined' || typeof caches.open !== 'function') return null
  return nativeSessionOwner().current()
}

/** XHR still supplies progress events, while its real send is admitted against the same durable worker/native barrier. */
export async function nativePrivateDispatch(epoch: string, dispatch: () => void): Promise<boolean> {
  return (await nativeSessionOwner().privateDispatch(epoch, dispatch)).started
}

export async function packRequest(request: Request): Promise<RequestEnvelope> {
  return { url: request.url, method: request.method, headers: [...request.headers], ...(request.method !== 'GET' && request.method !== 'HEAD' ? { body: await request.blob() } : {}) }
}
export function unpackRequest(request: RequestEnvelope, origin: string, signal: AbortSignal): Request {
  const url = new URL(request.url)
  if (url.origin !== origin || !url.pathname.startsWith('/api/')) throw new TypeError('Некорректный запрос сеанса.')
  return new Request(url, { method: request.method, headers: request.headers, body: request.body, credentials: 'same-origin', signal })
}
export async function packResponse(response: Response): Promise<ResponseEnvelope> {
  return { status: response.status, statusText: response.statusText, headers: [...response.headers], body: await response.blob() }
}

async function rpc(worker: ServiceWorker, message: object, signal?: AbortSignal): Promise<Response> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const abort = () => {
      channel.port1.postMessage({ type: AUTH_RPC_ABORT })
      finish()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      channel.port1.postMessage({ type: AUTH_RPC_ABORT })
      finish()
      reject(new TypeError('Не удалось проверить состояние сеанса. Повторите запрос.'))
    }, 20_000)
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      channel.port1.close()
    }
    channel.port1.onmessage = (event: MessageEvent<RpcReply>) => {
      finish()
      if (event.data.error) {
        const { name, message: text } = event.data.error
        reject(name === 'AbortError' ? new DOMException(text, name) : new TypeError(text))
      } else if (event.data.response) {
        const answer = event.data.response
        resolve(new Response([204, 205, 304].includes(answer.status) ? null : answer.body, answer))
      } else reject(new TypeError('Не удалось подтвердить ответ сеанса.'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    worker.postMessage(message, [channel.port2])
  })
}

/** Controlled requests keep native fetch/XHR; an uncontrolled page delegates to the active worker before falling back. */
export async function sessionFetch(request: Request): Promise<Response> {
  const worker = await activeSessionWorker()
  if (worker && navigator.serviceWorker.controller === worker) return fetch(request)
  if (worker) return rpc(worker, { type: AUTH_EXCHANGE, request: await packRequest(request.clone()) }, request.signal)
  const api = nativeSessionOwner()
  const path = new URL(request.url).pathname
  if (request.method === 'POST' && (SESSION_CHANGE.test(path) || path === '/api/auth/refresh')) {
    const id = request.headers.get(AUTH_PAUSE_HEADER)
    if ((SESSION_START.test(path) || path === '/api/auth/own-password') && (!id || !await api.admit(id, request.headers.get(SESSION_EPOCH_HEADER) ?? ''))) {
      return new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json', [SESSION_STALE_HEADER]: '1' } })
    }
    return api.auth(request)
  }
  return api.network(request)
}

export async function probeSession(epoch: string, signal?: AbortSignal): Promise<Response> {
  const worker = await activeSessionWorker()
  if (worker) return rpc(worker, { type: AUTH_PROBE, epoch }, signal)
  return nativeSessionOwner().probe(location.origin, epoch, signal)
}

/** XHR without a controller and WebSocket recovery use the same exchange owner as HTTP and background SW requests. */
export async function refreshSession(epoch: string, revision: number, signal?: AbortSignal): Promise<Response> {
  const request = new Request(new URL('/api/auth/refresh', location.origin), {
    method: 'POST', credentials: 'same-origin', headers: { [SESSION_EPOCH_HEADER]: epoch, [CREDENTIAL_REVISION_HEADER]: String(revision) }, signal,
  })
  return sessionFetch(request)
}
