/// <reference lib="webworker" />
// Service worker: app shell precache, offline workspace, web push. Built by vite-plugin-pwa (injectManifest).
import { clientsClaim } from 'workbox-core'
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { OfflineApi } from './pwa/offlineApi'
import { PRODUCT_NAME } from './product'
import { writePendingLink } from './pwa/pendingLink'
import { AUTH_EXCHANGE, AUTH_PROBE, AUTH_RPC_ABORT, REPLAYABLE_BODY_HEADER } from './pwa/cookieExchange'
import { packResponse, unpackRequest, type RequestEnvelope } from './pwa/sessionTransport'
import {
  base64UrlToBytes,
  confirmsSessionStart,
  ME_PATH,
  isProtectedApi,
  SESSION_ENDED,
  SESSION_STATE,
  AUTH_BEGIN,
  AUTH_FINISHED,
  AUTH_EFFECT_COMPLETE,
  AUTH_BOOTSTRAP,
  AUTH_CANCEL,
  SNAPSHOT_UPDATED,
  CONTENT_INVALIDATE,
  CONTENT_INVALIDATED,
  SESSION_CHANGE,
  SESSION_START,
  WORKSPACE_PATH,
  type PushPayload,
} from './pwa/shared'

declare let self: ServiceWorkerGlobalScope & { __WB_MANIFEST: (PrecacheEntry | string)[] }

const SCOPE = self.registration.scope // ends with '/', e.g. https://host/ or https://host/task-manager/
const DEFAULT_TITLE = PRODUCT_NAME
const notifyPages = async (message: object) => {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if ('type' in message && message.type === SESSION_ENDED && 'state' in message) {
    const latest = await offlineApi.current()
    if (latest.epoch !== (message.state as { epoch: string }).epoch || !latest.ended) return
  }
  for (const client of clients) client.postMessage(message)
}
const offlineApi = new OfflineApi(
  caches,
  fetch.bind(self),
  (epoch, state) => notifyPages({ type: SESSION_ENDED, epoch, state }),
  () => notifyPages({ type: SNAPSHOT_UPDATED }),
  (id, epoch, state) => notifyPages({ type: AUTH_FINISHED, id, epoch, state }),
)

// --- App shell ---

precacheAndRoute(self.__WB_MANIFEST)
cleanupOutdatedCaches()
// First install takes over the open page right away; later updates wait for SKIP_WAITING (UpdatePrompt).
clientsClaim()

self.addEventListener('message', (event) => {
  if (event.data?.type === 'CONNECTIVITY_CAPABILITIES') {
    event.ports[0]?.postMessage({ diagnosticsWithoutRefresh: true })
    return
  }
  if (event.data?.type === AUTH_EXCHANGE || event.data?.type === AUTH_PROBE) {
    const port = event.ports[0]
    if (!port) return
    const controller = new AbortController()
    port.onmessage = (message) => { if (message.data?.type === AUTH_RPC_ABORT) controller.abort() }
    const work = async () => {
      try {
        const response = event.data.type === AUTH_PROBE
          ? await offlineApi.probe(self.location.origin, String(event.data.epoch), controller.signal)
          : await ownerFetch(unpackRequest(event.data.request as RequestEnvelope, self.location.origin, controller.signal), (pending) => event.waitUntil(pending))
        port.postMessage({ response: await packResponse(response) })
      } catch (error) {
        port.postMessage({ error: { name: error instanceof Error ? error.name : 'TypeError', message: 'Не удалось выполнить запрос сеанса. Повторите попытку.' } })
      } finally { port.close() }
    }
    event.waitUntil(work())
    return
  }
  if (event.data?.type === CONTENT_INVALIDATE && typeof event.data.epoch === 'string') {
    event.waitUntil(offlineApi.invalidateContent(event.data.epoch).then(async (accepted) => {
      const state = await offlineApi.current()
      if (accepted) await notifyPages({ type: CONTENT_INVALIDATED, epoch: state.epoch, revision: state.contentRevision })
      event.ports[0]?.postMessage({ epoch: state.epoch, accepted })
    }))
  }
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting()
  if (event.data?.type === SESSION_ENDED && typeof event.data.epoch === 'string') event.waitUntil(offlineApi.end(event.data.expired !== false, event.data.epoch))
  if (event.data?.type === SESSION_STATE) event.waitUntil(offlineApi.current().then((state) => event.ports[0]?.postMessage(state)))
  if (event.data?.type === AUTH_BEGIN && typeof event.data.id === 'string' && typeof event.data.epoch === 'string') {
    event.waitUntil(offlineApi.admit(event.data.id, event.data.epoch).then(async (admitted) => {
      event.ports[0]?.postMessage({ ...await offlineApi.current(), admitted })
    }))
  }
  if (event.data?.type === AUTH_EFFECT_COMPLETE && typeof event.data.id === 'string' && typeof event.data.epoch === 'string') {
    event.waitUntil(offlineApi.completeEffect(event.data.id, event.data.epoch).then(async () => {
      event.ports[0]?.postMessage(await offlineApi.current())
    }))
  }
  if (event.data?.type === AUTH_BOOTSTRAP && typeof event.data.id === 'string' && typeof event.data.userId === 'string') {
    event.waitUntil(offlineApi.bootstrap(event.data.id, event.data.userId, self.location.origin).then(async (state) => {
      event.ports[0]?.postMessage({ ...await offlineApi.current(), accepted: Boolean(state) })
    }).catch(async () => { event.ports[0]?.postMessage({ ...await offlineApi.current(), accepted: false }) }))
  }
  if (event.data?.type === AUTH_CANCEL && typeof event.data.id === 'string') {
    event.waitUntil(offlineApi.cancelOwned(event.data.id, typeof event.data.epoch === 'string' ? event.data.epoch : undefined))
  }
})

try {
  // Any in-app address (/, /invite/<token>) opens the cached shell; /api/* and the OAuth/MCP server
  // (/authorize from an AI assistant's connect button, /.well-known/*) always go to the network.
  const SERVER_ONLY = [/^\/api\//, /^\/(authorize|token|register|revoke|mcp)(\/|\?|$)/, /^\/\.well-known\//]
  registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), { denylist: SERVER_ONLY }))
} catch {
  // Dev build without a precached index.html.
}

// --- API: only the workspace and "who am I" are cached, for offline reading ---

const OFFLINE_READABLE = new Set([WORKSPACE_PATH, ME_PATH])

async function ownerFetch(request: Request, waitUntil: (work: Promise<unknown>) => void = (work) => { void work.catch(() => undefined) }): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'POST' && (SESSION_CHANGE.test(url.pathname) || url.pathname === '/api/auth/refresh')) {
    const response = await offlineApi.auth(request, (epoch) => withTimeout(forgetSubscriptionOnServer(epoch), 500), waitUntil)
    if (SESSION_START.test(url.pathname) && await confirmsSessionStart(response)) void resyncSubscription()
    return response
  }
  if (request.method === 'GET' && url.search === '' && OFFLINE_READABLE.has(url.pathname)) return offlineApi.snapshot(request, waitUntil)
  return offlineApi.network(request)
}

registerRoute(
  ({ url, request, sameOrigin }) =>
    sameOrigin && request.method === 'GET' && url.search === '' && OFFLINE_READABLE.has(url.pathname),
  ({ request, event }) => offlineApi.snapshot(request, (work) => event.waitUntil(work)),
  'GET',
)

// Login/logout change who the cached data belongs to (SESSION_CHANGE, SESSION_START: pwa/shared.ts).
registerRoute(
  ({ url, sameOrigin }) => sameOrigin && (SESSION_CHANGE.test(url.pathname) || url.pathname === '/api/auth/refresh'),
  ({ request, event }) => ownerFetch(request, work => event.waitUntil(work)),
  'POST',
)
// All other protected API calls remain network-only, but a 401 must revoke the same personal cache in every tab.
for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
  registerRoute(
    ({ url, sameOrigin }) => sameOrigin && isProtectedApi(url.pathname),
    ({ request }) => offlineApi.network(request),
    method,
  )
}

// --- Web push ---

self.addEventListener('push', (event) => {
  const payload = readPayload(event.data)
  const options: NotificationOptions & { renotify?: boolean } = {
    body: payload.body,
    icon: new URL('icons/icon-192.png', SCOPE).href,
    badge: new URL('icons/badge-96.png', SCOPE).href,
    lang: 'ru',
    data: { url: appUrl(payload.url) },
  }
  if (payload.tag) {
    options.tag = payload.tag
    // Same tag replaces the old notification but still rings.
    options.renotify = true
  }
  const badge = setBadge(payload.badge)
  event.waitUntil(Promise.all([self.registration.showNotification(payload.title, options), badge]))
})

/** The number on the installed app's icon; unsupported browsers just skip it. */
async function setBadge(count: number | undefined): Promise<void> {
  if (count === undefined) return
  const nav = self.navigator as WorkerNavigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
  try {
    await (count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.())
  } catch {
    // Not allowed here (e.g. not installed): nothing to do.
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data as { url?: string } | null)?.url ?? SCOPE
  event.waitUntil(openApp(url))
})

// The browser rotated the subscription (expiry, key change): tell the server about the new one.
self.addEventListener('pushsubscriptionchange', (event) => {
  const e = event as ExtendableEvent & { oldSubscription?: PushSubscription | null; newSubscription?: PushSubscription | null }
  e.waitUntil(replaceSubscription(e.oldSubscription ?? null, e.newSubscription ?? null))
})

function readPayload(data: PushMessageData | null): PushPayload {
  if (!data) return { title: DEFAULT_TITLE, body: '' }
  try {
    const json = data.json() as Partial<PushPayload>
    return {
      title: typeof json.title === 'string' && json.title ? json.title : DEFAULT_TITLE,
      body: typeof json.body === 'string' ? json.body : '',
      url: typeof json.url === 'string' ? json.url : undefined,
      tag: typeof json.tag === 'string' && json.tag ? json.tag : undefined,
      badge: typeof json.badge === 'number' ? json.badge : undefined,
    }
  } catch {
    return { title: DEFAULT_TITLE, body: data.text() }
  }
}

/** '/x' is a path inside the app (under its base); anything off-origin falls back to the home page. */
function appUrl(url: string | undefined): string {
  if (!url) return SCOPE
  try {
    const resolved = new URL(url.startsWith('/') && !url.startsWith('//') ? url.slice(1) : url, SCOPE)
    return resolved.origin === self.location.origin ? resolved.href : SCOPE
  } catch {
    return SCOPE
  }
}

async function openApp(url: string): Promise<void> {
  const id = crypto.randomUUID()
  const taskId = new URL(url).searchParams.get('task')
  // The link goes to the mailbox first (pwa/pendingLink.ts): a page woken from the background may never get the message.
  // Not awaited before focus(): the click's permission to focus does not survive a long await.
  const stored = writePendingLink(caches, { url, id, at: Date.now() }).then(
    () => true,
    () => false,
  )
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const client = windows.find((c) => c.url.startsWith(SCOPE))
  if (!client) {
    await self.clients.openWindow(url)
    await report('push-click', { window: false, action: 'openWindow', stored: await stored, taskId })
    return
  }
  // iOS may refuse the focus (the app was in the background); the link must reach the page all the same.
  let focused: WindowClient = client
  let focus = 'ok'
  try {
    focused = await client.focus()
  } catch {
    focus = 'refused'
  }
  if (new URL(url).search) {
    // The open app follows ?task=… itself (MainScreen), keeping its state instead of reloading. Sent even when the window
    // seems to be on this address already: iOS may report the address the window opened with, not the one it shows.
    const kept = await stored
    focused.postMessage({ type: 'open', url, id })
    await report('push-click', { window: true, focus, action: 'message', stored: kept, taskId })
    return
  }
  if (focused.url !== url) {
    try {
      await focused.navigate(url)
    } catch {
      // Uncontrolled window: leave it where it is.
    }
  }
  await report('push-click', { window: true, focus, action: focused.url === url ? 'none' : 'navigate', taskId })
}

/** A line for the server log about what a tap did (POST /api/diagnostics): ids and flags only. Never holds the tap up. */
function report(event: string, details: Record<string, string | number | boolean | null>): Promise<void> {
  const sent = api('POST', '/api/diagnostics', { source: 'sw', event, details }).then(
    () => undefined,
    () => undefined,
  )
  return withTimeout(sent, 2000)
}

const SUBSCRIPTIONS_URL = '/api/push/subscriptions'

function api(method: string, path: string, body?: unknown, logoutCleanupEpoch?: string): Promise<Response> {
  return offlineApi.network(new Request(new URL(path, self.location.origin), {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json', [REPLAYABLE_BODY_HEADER]: '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), logoutCleanupEpoch)
}

function subscriptionBody(sub: PushSubscription) {
  const json = sub.toJSON()
  return { endpoint: sub.endpoint, keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' } }
}

async function forgetSubscriptionOnServer(epoch?: string): Promise<void> {
  try {
    const sub = await self.registration.pushManager.getSubscription()
    if (sub) await api('DELETE', SUBSCRIPTIONS_URL, { endpoint: sub.endpoint }, epoch)
  } catch {
    // Offline or already gone: logout must still go through.
  }
}

async function resyncSubscription(): Promise<void> {
  try {
    const sub = await self.registration.pushManager.getSubscription()
    if (sub) await api('POST', SUBSCRIPTIONS_URL, subscriptionBody(sub))
  } catch {
    // PushSettings re-syncs when it is opened.
  }
}

async function replaceSubscription(old: PushSubscription | null, next: PushSubscription | null): Promise<void> {
  try {
    let sub = next
    if (!sub) {
      const response = await api('GET', '/api/push/public-key')
      const publicKey = response.ok ? ((await response.json()) as { publicKey: string | null }).publicKey : null
      if (!publicKey) return
      sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(publicKey) })
    }
    await api('POST', SUBSCRIPTIONS_URL, subscriptionBody(sub))
    if (old && old.endpoint !== sub.endpoint) await api('DELETE', SUBSCRIPTIONS_URL, { endpoint: old.endpoint })
  } catch {
    // Next visit to PushSettings fixes it.
  }
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return Promise.race([promise, new Promise<void>((resolve) => setTimeout(resolve, ms))])
}
