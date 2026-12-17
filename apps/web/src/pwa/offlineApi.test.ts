import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_COOKIE_STATE_HEADER } from '@task-manager/shared/model'
import { originLocks } from './authTestSupport'
import { AUTH_TIMEOUT_MS, OfflineApi, SESSION_CACHE, SNAPSHOT_TIMEOUT_MS } from './offlineApi'
import { API_CACHE, AUTH_PAUSE_HEADER, CACHED_AT_HEADER, SESSION_EPOCH_HEADER, SESSION_STALE_HEADER } from './shared'

async function admittedAuth(api: OfflineApi, request: Request): Promise<Response> {
  const id = crypto.randomUUID()
  const epoch = request.headers.get(SESSION_EPOCH_HEADER)!
  if (!await api.admit(id, epoch)) return new Response('{"error":"unauthorized"}', { status: 401, headers: { [SESSION_STALE_HEADER]: '1' } })
  const headers = new Headers(request.headers)
  headers.set(AUTH_PAUSE_HEADER, id)
  const send = api.auth.bind(api)
  return send(new Request(request, { headers }))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function memoryStorage() {
  const entries = new Map<string, Map<string, Response>>()
  const key = (value: RequestInfo | URL) => typeof value === 'string' ? new URL(value, 'https://tasks.test').href : value instanceof URL ? value.href : value.url
  const storage = {
    open: async (name: string) => {
      let items = entries.get(name)
      if (!items) { items = new Map(); entries.set(name, items) }
      return {
        match: async (request: RequestInfo | URL) => items.get(key(request))?.clone(),
        put: async (request: RequestInfo | URL, response: Response) => { items.set(key(request), response.clone()) },
        delete: async (request: RequestInfo | URL) => items.delete(key(request)),
      }
    },
    delete: vi.fn(async (name: string) => entries.delete(name)),
  } as unknown as CacheStorage
  return { storage, entries }
}
const request = () => new Request('https://tasks.test/api/workspace')
const json = (body: string, cached = false) => new Response(body, {
  headers: { 'Content-Type': 'application/json', ...(cached ? { [CACHED_AT_HEADER]: '2026-11-05T09:00:00Z' } : {}) },
})
async function seeded() {
  const memory = memoryStorage()
  const cache = await memory.storage.open(API_CACHE)
  await cache.put(request(), json('{"me":{"id":"11111111-1111-4111-8111-111111111111"},"tasks":["snapshot"]}', true))
  const fonts = await memory.storage.open('public-fonts')
  await fonts.put('/font.woff2', new Response('font'))
  return memory
}
beforeEach(() => vi.stubGlobal('navigator', { locks: originLocks() }))
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('personal offline snapshots', () => {
  it('keeps a non-snapshot shared read active until its entire body arrives', async () => {
    const { storage } = await seeded()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const headersReceived = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async () => {
      headersReceived.resolve()
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { stream = controller } }), { headers: { 'Content-Type': 'application/json' } })
    })
    const api = new OfflineApi(storage, fetcher, async () => {}, async () => {})
    const read = () => api.network(new Request('https://tasks.test/api/chats/unread'))
    const first = read()
    await headersReceived.promise
    // Let the transport return headers while its body remains pending.
    await new Promise(resolve => setTimeout(resolve, 0))
    const second = read()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fetcher).toHaveBeenCalledOnce()
    stream.enqueue(new TextEncoder().encode('{"general":2}')); stream.close()
    const responses = await Promise.all([first, second])
    expect(await Promise.all(responses.map(response => response.json()))).toEqual([{ general: 2 }, { general: 2 }])
  })
  it('shares the real network read across cached fallbacks and across page subscribers', async () => {
    vi.useFakeTimers()
    const { storage } = await seeded(), pending = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>(async () => pending.promise), updated = vi.fn(async () => {})
    const api = new OfflineApi(storage, fetcher, async () => {}, updated), work: Promise<unknown>[] = []
    await api.current()
    const first = api.snapshot(request(), item => work.push(item))
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1)
    expect((await first).headers.has(CACHED_AT_HEADER)).toBe(true)
    const second = api.snapshot(request(), item => work.push(item))
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS + 1)
    expect((await second).headers.has(CACHED_AT_HEADER)).toBe(true)
    expect(fetcher).toHaveBeenCalledOnce()
    pending.resolve(json('{"tasks":["fresh"]}'))
    await Promise.all(work)
    expect(await (await (await storage.open(API_CACHE)).match(request()))!.json()).toEqual({ tasks: ['fresh'] })
    expect(updated).toHaveBeenCalledOnce()
  })
  it('does not refresh or revoke the accepted identity for a diagnostic401', async () => {
    const { storage } = await seeded(), revoked = vi.fn(async () => {})
    const fetcher = vi.fn<typeof fetch>(async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
    const api = new OfflineApi(storage, fetcher, revoked, async () => {})
    const before = await api.current()
    const result = await api.network(new Request('https://tasks.test/api/diagnostics', { method: 'POST', headers: { 'x-tm-diagnostics-only': '1', [SESSION_EPOCH_HEADER]: before.epoch } }))
    expect(result.status).toBe(401); expect(fetcher).toHaveBeenCalledOnce(); expect(revoked).not.toHaveBeenCalled()
    expect((await api.current()).epoch).toBe(before.epoch); expect((await api.current()).ended).toBe(false)
  })
  it('acknowledges a same-epoch content purge and rejects an older snapshot after network and worker restart', async () => {
    const { storage, entries } = await seeded()
    await (await storage.open(API_CACHE)).put('/api/auth/me', json('{"me":{"id":"same-user"}}'))
    const entered = deferred<void>(), pending = deferred<Response>()
    const revoked = vi.fn(async () => {}), work: Promise<unknown>[] = []
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => { entered.resolve(); return pending.promise }).mockResolvedValue(json('{"tasks":[]}'))
    const api = new OfflineApi(storage, fetcher, revoked, vi.fn(async () => {}))
    const before = await api.current()
    const loading = api.snapshot(request(), (promise) => work.push(promise))
    await entered.promise
    expect(await api.invalidateContent(before.epoch)).toBe(true)
    expect(await (await storage.open(API_CACHE)).match(request())).toBeUndefined()
    pending.resolve(json('{"tasks":["permanently-removed"]}'))
    expect((await loading).status).toBe(409)
    await Promise.all(work)
    expect(entries.get(API_CACHE)!.size).toBe(1) // Identity remains available to the offline bootstrap.
    expect(await api.current()).toMatchObject({ epoch: before.epoch, ended: false, contentRevision: 1 })
    expect(revoked).not.toHaveBeenCalled()
    expect(await (await api.snapshot(request(), () => {})).json()).toEqual({ tasks: [] })
    const restarted = new OfflineApi(storage, vi.fn(async () => { throw Error('offline') }), revoked, vi.fn(async () => {}))
    expect(await restarted.current()).toMatchObject({ epoch: before.epoch, contentRevision: 1 })
    expect(await (await restarted.snapshot(request(), () => {})).json()).toEqual({ tasks: [] })
    expect(await (await restarted.snapshot(new Request('https://tasks.test/api/auth/me'), () => {})).json()).toEqual({ me: { id: 'same-user' } })
    expect(await restarted.invalidateContent('another-authentication-epoch')).toBe(false)
  })

  it('a cache.put already in flight finishes before purge ACK and cannot restore an old snapshot afterward', async () => {
    const { storage, entries } = memoryStorage()
    const open = storage.open.bind(storage), entered = deferred<void>(), release = deferred<void>()
    vi.spyOn(storage, 'open').mockImplementation(async (name) => {
      const cache = await open(name)
      if (name !== API_CACHE) return cache
      return { ...cache, put: async (key: RequestInfo | URL, value: Response) => { entered.resolve(); await release.promise; await cache.put(key, value) } } as Cache
    })
    const work: Promise<unknown>[] = []
    const api = new OfflineApi(storage, vi.fn(async () => json('{"tasks":["old"]}')), vi.fn(async () => {}), vi.fn(async () => {}))
    const before = await api.current(), loading = api.snapshot(request(), (promise) => work.push(promise))
    await entered.promise
    const purged = api.invalidateContent(before.epoch)
    release.resolve()
    expect(await purged).toBe(true)
    expect((await loading).status).toBe(409)
    await Promise.all(work)
    expect(entries.get(API_CACHE)!.size).toBe(0)
  })

  it('passes the public OAuth redirect through unchanged even after a durable logout', async () => {
    const { storage } = await seeded()
    const redirect = Response.redirect('https://tasks.test/consent', 302)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(redirect)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    await api.end(false)
    const ended = await api.current()
    const authorize = new Request('https://tasks.test/api/oauth/authorize', { redirect: 'manual' })
    expect(await api.network(authorize)).toBe(redirect)
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(authorize)
    expect(redirect.headers.get('Location')).toBe('https://tasks.test/consent')
    expect(redirect.headers.get(SESSION_EPOCH_HEADER)).toBeNull()
    expect(await api.current()).toEqual(ended)
  })

  it('does not revoke the current identity or snapshot for a public OAuth401', async () => {
    const { storage, entries } = await seeded()
    const unauthorized = new Response(null, { status: 401 })
    const revoked = vi.fn(async () => {})
    const api = new OfflineApi(storage, vi.fn(async () => unauthorized), revoked, vi.fn(async () => {}))
    const before = await api.current()
    expect(await api.network(new Request('https://tasks.test/api/oauth/authorize'))).toBe(unauthorized)
    expect(await api.current()).toEqual(before)
    expect(revoked).not.toHaveBeenCalled()
    expect(entries.has(API_CACHE)).toBe(true)
  })

  it('keeps public OAuth navigation available without changing an admitted auth pause', async () => {
    const { storage } = await seeded()
    const pending = deferred<Response>()
    const entered = deferred<void>()
    const redirect = Response.redirect('https://tasks.test/consent', 302)
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => { entered.resolve(); return pending.promise }).mockResolvedValueOnce(redirect)
    const finished = vi.fn(async () => {})
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}), finished)
    const before = await api.current()
    const auth = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: before.epoch } }))
    await entered.promise
    try {
      const paused = await api.current()
      expect(paused.epoch).toBe(before.epoch)
      expect(paused.authIds).toHaveLength(1)
      expect((await api.network(new Request('https://tasks.test/api/auth/me'))).status).toBe(503)
      const authorize = new Request('https://tasks.test/api/oauth/authorize?client_id=unit-test&state=synthetic', { redirect: 'manual' })
      expect(await api.network(authorize)).toBe(redirect)
      expect(fetcher).toHaveBeenNthCalledWith(2, authorize)
      expect(await api.current()).toEqual(paused)
      expect(finished).not.toHaveBeenCalled()
      expect((await api.network(new Request('https://tasks.test/api/auth/me'))).status).toBe(503)
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(await (await (await storage.open(API_CACHE)).match(request()))!.json()).toEqual({ me: { id: '11111111-1111-4111-8111-111111111111' }, tasks: ['snapshot'] })
    } finally {
      pending.resolve(new Response(null, { status: 400 }))
      await auth
    }
  })

  it.each(['error', 'opaque', 'opaqueredirect'] as const)('preserves a status0 %s response without reconstructing or stamping it', async (type) => {
    const { storage, entries } = await seeded()
    const response = Response.error()
    // Node exposes a real status0 error; only a browser can produce the other filtered response types.
    if (type !== 'error') Object.defineProperty(response, 'type', { value: type })
    const revoked = vi.fn(async () => {})
    const api = new OfflineApi(storage, vi.fn(async () => response), revoked, vi.fn(async () => {}))
    const before = await api.current()
    const received = await api.network(new Request('https://tasks.test/api/tasks/t1'))
    expect(received).toBe(response)
    expect(received.status).toBe(0)
    expect(received.type).toBe(type)
    expect(received.headers.get(SESSION_EPOCH_HEADER)).toBeNull()
    expect(await api.current()).toEqual(before)
    expect(revoked).not.toHaveBeenCalled()
    expect(entries.has(API_CACHE)).toBe(true)
  })

  it('rejects a late status0 response after revocation instead of bypassing the session guard', async () => {
    const { storage } = await seeded()
    const pending = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(pending.promise)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const response = api.network(new Request('https://tasks.test/api/tasks/t1'))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    await api.end(true)
    pending.resolve(Response.error())
    const received = await response
    expect(received.status).toBe(401)
    expect(received.headers.get(SESSION_STALE_HEADER)).toBe('1')
  })

  it.each(['application/json', 'text/plain'])('still stamps an ordinary %s response and preserves its body, status and headers', async (contentType) => {
    const { storage } = await seeded()
    const original = new Response('{"ok":true}', { status: 201, statusText: 'Created', headers: { 'Content-Type': contentType, 'X-Original': 'kept' } })
    const api = new OfflineApi(storage, vi.fn(async () => original), vi.fn(async () => {}), vi.fn(async () => {}))
    const before = await api.current()
    const received = await api.network(new Request('https://tasks.test/api/tasks/t1', { method: 'POST' }))
    expect(received).not.toBe(original)
    expect(received.status).toBe(201)
    expect(received.statusText).toBe('Created')
    expect(received.headers.get(SESSION_EPOCH_HEADER)).toBe(before.epoch)
    expect(received.headers.get('Content-Type')).toBe(contentType)
    expect(received.headers.get('X-Original')).toBe('kept')
    expect(original.headers.get(SESSION_EPOCH_HEADER)).toBeNull()
    expect(await received.text()).toBe('{"ok":true}')
  })

  it.each([
    ['GET', '/api/oauth/requests/r1'],
    ['POST', '/api/oauth/requests/r1/decision'],
    ['GET', '/api/ai-connections'],
    ['PATCH', '/api/users/me'],
  ])('still revokes personal data after %s %s returns401', async (method, path) => {
    const { storage, entries } = await seeded()
    const revoked = vi.fn(async () => {})
    const api = new OfflineApi(storage, vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } })), revoked, vi.fn(async () => {}))
    expect((await api.network(new Request(`https://tasks.test${path}`, { method }))).status).toBe(401)
    expect((await api.current()).ended).toBe(true)
    expect(revoked).toHaveBeenCalledOnce()
    expect(entries.has(API_CACHE)).toBe(false)
    expect(entries.has('public-fonts')).toBe(true)
  })

  it.each([204, 205, 304])('normalizes null-body status%s in protected responses with a browser-provided stream', async (status) => {
    for (const contentType of ['text/plain', 'application/json']) {
      const { storage } = await seeded()
      const response = new Response(null, { status, headers: { 'Content-Type': contentType } })
      Object.defineProperty(response, 'body', { value: new ReadableStream() })
      const api = new OfflineApi(storage, vi.fn(async () => response), vi.fn(async () => {}), vi.fn(async () => {}))
      const received = await api.network(new Request('https://tasks.test/api/tasks/t1/seen', { method: 'POST' }))
      expect(received.status).toBe(status)
      expect(received.body).toBeNull()
      expect(await received.text()).toBe('')
    }
  })

  it.each([400, 401])('preserves active A and its snapshot after an admitted public auth %s, releasing only that admission', async (status) => {
    const { storage } = await seeded()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"error":"unauthorized"}', {
      status, headers: { 'Content-Type': 'application/json', [AUTH_COOKIE_STATE_HEADER]: 'unchanged' },
    }))
    const revoked = vi.fn(async () => {})
    const finished = vi.fn(async () => {})
    const api = new OfflineApi(storage, fetcher, revoked, vi.fn(async () => {}), finished)
    const a = await api.current()
    const response = await admittedAuth(api, new Request('https://tasks.test/api/auth/verify', {
      method: 'POST', headers: { [SESSION_EPOCH_HEADER]: a.epoch },
    }))
    expect(response.status).toBe(status)
    expect(await api.current()).toEqual(a)
    expect(revoked).not.toHaveBeenCalled()
    const authId = (fetcher.mock.calls[0]![0] as Request).headers.get(AUTH_PAUSE_HEADER)
    expect(authId).toBeTruthy()
    expect(finished).toHaveBeenCalledExactlyOnceWith(authId, a.epoch, expect.objectContaining({ epoch: a.epoch, ended: false, authIds: [] }))
    expect(await (await (await storage.open(API_CACHE)).match(request()))!.json()).toEqual({ me: { id: '11111111-1111-4111-8111-111111111111' }, tasks: ['snapshot'] })
    const restarted = new OfflineApi(storage, fetcher, revoked, vi.fn(async () => {}))
    expect(await restarted.current()).toEqual(a)
  })

  it.each(['html', 'incomplete'])('quarantines active A after a cookie-changing auth with an unconfirmed %s body while preserving its snapshot', async (kind) => {
    const { storage, entries } = await seeded()
    const response = kind === 'html' ? new Response('<html>proxy</html>', { headers: { 'Content-Type': 'text/html' } }) : json('{"me":{}}')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const a = await api.current()
    expect((await admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: a.epoch } }))).status).toBe(200)
    expect(await api.current()).toMatchObject({ epoch: a.epoch, ended: false })
    expect((await api.current()).authIds).toHaveLength(1)
    expect(entries.has(API_CACHE)).toBe(true)
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect((await restarted.snapshot(request(), () => {})).status).toBe(503)
    expect(await (await (await storage.open(API_CACHE)).match(request()))!.json()).toEqual({ me: { id: '11111111-1111-4111-8111-111111111111' }, tasks: ['snapshot'] })
  })
  it('expires a pre-dispatch admission without ending the current session or sending auth', async () => {
    vi.useFakeTimers()
    const { storage } = await seeded()
    const fetcher = vi.fn<typeof fetch>()
    const finished = vi.fn(async () => {})
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}), finished)
    const state = await api.current()
    expect(await api.admit('closed-before-fetch', state.epoch)).toBe(true)
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS)
    expect((await api.current()).ended).toBe(false)
    expect((await api.current()).authIds).toEqual([])
    expect(finished).toHaveBeenCalledOnce()
    const late = await api.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: state.epoch, [AUTH_PAUSE_HEADER]: 'closed-before-fetch' } }))
    expect(late.status).toBe(401)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('independently confirms first-controller identity on the trusted worker origin and clears the old snapshot', async () => {
    const { storage, entries } = await seeded()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(json('{"me":{"id":"u1"}}'))
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const next = await api.bootstrap('first-auth', 'u1', 'https://tasks.test')
    expect(next?.ended).toBe(false)
    expect(fetcher.mock.calls[0]![0]).toMatchObject({ url: 'https://tasks.test/api/auth/me', credentials: 'same-origin' })
    expect(entries.has(API_CACHE)).toBe(false)
    expect((await api.current()).epoch).toBe(next?.epoch)
  })

  it.each(['mismatch', 'html', 'incomplete', '401'])('rejects first-controller bootstrap %s and persists its refusal', async (answer) => {
    const { storage } = await seeded()
    const response = answer === 'html' ? new Response('<html>proxy</html>', { headers: { 'Content-Type': 'text/html' } })
      : answer === '401' ? new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } })
        : json(answer === 'mismatch' ? '{"me":{"id":"other"}}' : '{"me":{}}')
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect(await api.bootstrap('first-auth', 'u1', 'https://tasks.test')).toBeNull()
    expect((await api.current()).ended).toBe(true)
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect((await restarted.current()).ended).toBe(true)
    expect(await restarted.bootstrap('retry', 'u1', 'https://tasks.test')).toBeNull()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not release an abort-ignoring first-controller body before the underlying exchange settles', async () => {
    vi.useFakeTimers()
    const { storage } = await seeded()
    const body = deferred<Blob>()
    const response = json('{"me":{"id":"u1"}}')
    vi.spyOn(response, 'blob').mockReturnValue(body.promise)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const pending = api.bootstrap('first-auth', 'u1', 'https://tasks.test')
    const observed = pending.catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    let settled = false
    void observed.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS)
    expect(settled).toBe(false)
    body.resolve(new Blob(['{"me":{"id":"u1"}}']))
    expect(await observed).toBeNull()
    await vi.advanceTimersByTimeAsync(0) // Drain the late body/identity/mutation chain before inspecting durable state.
    expect((await api.current()).ended).toBe(true)
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect((await restarted.current()).ended).toBe(true)
  })

  it('an activating worker waits for a native exchange and adopts its completed identity after admission cleanup', async () => {
    const { storage } = await seeded()
    const response = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValue(response.promise)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const state = await api.current()
    const pending = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: state.epoch } }))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    response.resolve(json('{"me":{"id":"u1"}}'))
    await pending
    expect(await restarted.current()).toMatchObject({ ended: false, userId: 'u1' })
  })
  it('uses a cached snapshot at the full-body deadline even if headers have already arrived, then refreshes automatically', async () => {
    vi.useFakeTimers()
    const { storage } = await seeded()
    const body = deferred<Blob>()
    const response = json('{"tasks":["fresh"]}')
    vi.spyOn(response, 'blob').mockReturnValue(body.promise)
    const updated = vi.fn(async () => {})
    const api = new OfflineApi(storage, vi.fn(async () => response), vi.fn(async () => {}), updated)
    const background: Promise<unknown>[] = []
    const pending = api.snapshot(request(), (work) => background.push(work))
    await vi.advanceTimersByTimeAsync(SNAPSHOT_TIMEOUT_MS - 1)
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const cached = await pending
    expect(cached.headers.get(CACHED_AT_HEADER)).toBe('2026-11-05T09:00:00Z')
    expect(await cached.json()).toEqual({ me: { id: '11111111-1111-4111-8111-111111111111' }, tasks: ['snapshot'] })
    body.resolve(new Blob(['{"tasks":["fresh"]}']))
    await Promise.all(background)
    expect(updated).toHaveBeenCalledOnce()
    expect(await (await (await storage.open(API_CACHE)).match(request()))!.json()).toEqual({ tasks: ['fresh'] })
  })

  it('uses a fast complete fresh response without flashing the cached snapshot', async () => {
    const { storage } = await seeded()
    const api = new OfflineApi(storage, vi.fn(async () => json('{"tasks":["fresh"]}')), vi.fn(async () => {}), vi.fn(async () => {}))
    const response = await api.snapshot(request(), () => {})
    expect(response.headers.get(CACHED_AT_HEADER)).toBeNull()
    expect(await response.json()).toEqual({ tasks: ['fresh'] })
  })

  it('keeps an offline snapshot before a received revocation, and clears only personal data after a protected401', async () => {
    const { storage, entries } = await seeded()
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('{"error":"unauthorized"}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
    const revoked = vi.fn(async () => {})
    const api = new OfflineApi(storage, fetcher, revoked, vi.fn(async () => {}))
    const snapshot = await api.snapshot(request(), () => {})
    expect(await snapshot.json()).toEqual({ me: { id: '11111111-1111-4111-8111-111111111111' }, tasks: ['snapshot'] })
    expect((await api.network(new Request('https://tasks.test/api/tasks/t1'))).status).toBe(401)
    expect(entries.has(API_CACHE)).toBe(false)
    expect(entries.has('public-fonts')).toBe(true)
    expect(revoked).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ended: true, expired: true }))
    // A fresh worker instance on the next offline launch must honor the persisted revocation, without consulting old cookies.
    const restarted = new OfflineApi(storage, fetcher, revoked, vi.fn(async () => {}))
    expect((await restarted.snapshot(request(), () => {})).status).toBe(401)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('does not put a late network snapshot back after logout, and only a confirmed new sign-in removes the block', async () => {
    const { storage, entries } = await seeded()
    const late = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(late.promise).mockResolvedValue(json('{"tasks":["new user"]}'))
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const background: Promise<unknown>[] = []
    const pending = api.snapshot(request(), (work) => background.push(work))
    // Allow the request to enter fetch before revocation.
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    await api.end(false)
    late.resolve(json('{"tasks":["old user"]}'))
    expect((await pending).status).toBe(401)
    await Promise.all(background)
    expect(entries.has(API_CACHE)).toBe(false)
    const ended = await api.current()
    expect((await api.snapshot(request(), () => {})).status).toBe(401)
    await api.start(ended.epoch)
    expect(entries.has(SESSION_CACHE)).toBe(true) // The active epoch is persisted too, for worker restarts.
    expect(await (await api.snapshot(request(), () => {})).json()).toEqual({ tasks: ['new user'] })
  })

  it('does not turn an explicit502 from a proxy into an apparently successful cached snapshot', async () => {
    const { storage } = await seeded()
    const api = new OfflineApi(storage, vi.fn(async () => new Response('Bad Gateway', { status: 502 })), vi.fn(async () => {}), vi.fn(async () => {}))
    expect((await api.snapshot(request(), () => {})).status).toBe(502)
  })

  it('serializes revocation after a Cache.put which is already in progress, leaving no named personal cache', async () => {
    const { storage, entries } = await seeded()
    const cache = await storage.open(API_CACHE)
    const originalOpen = storage.open.bind(storage)
    vi.spyOn(storage, 'open').mockImplementation(async (name) => name === API_CACHE ? cache : originalOpen(name))
    const originalPut = cache.put.bind(cache)
    const putting = deferred<void>()
    const finishPut = deferred<void>()
    vi.spyOn(cache, 'put').mockImplementation(async (key, value) => {
      putting.resolve()
      await finishPut.promise
      await originalPut(key, value)
    })
    const api = new OfflineApi(storage, vi.fn(async () => json('{"tasks":["late private snapshot"]}')), vi.fn(async () => {}), vi.fn(async () => {}))
    const pending = api.snapshot(request(), () => {})
    await putting.promise
    const ended = api.end()
    finishPut.resolve()
    await ended
    expect((await pending).status).toBe(401)
    expect(entries.has(API_CACHE)).toBe(false)
  })

  it('ignores delayed page END(A) after a confirmed B, persists B across restart and still revokes current B', async () => {
    const { storage, entries } = await seeded()
    const notify = vi.fn(async () => {})
    const api = new OfflineApi(storage, vi.fn(async () => json('{}')), notify, vi.fn(async () => {}))
    const a = await api.current()
    await api.end(true, a.epoch)
    const revoked = await api.current()
    expect(revoked.epoch).not.toBe(a.epoch)
    expect(await api.start(a.epoch)).toBeNull() // verify begun before END cannot lift it.
    const b = (await api.start(revoked.epoch))!
    expect(await api.end(true, a.epoch)).toBe(false) // Delayed page-to-worker message A.
    expect(await api.current()).toEqual(b)
    const restarted = new OfflineApi(storage, vi.fn(async () => json('{}')), notify, vi.fn(async () => {}))
    expect(await restarted.current()).toEqual(b)
    await restarted.end(true, b.epoch)
    expect((await restarted.current()).ended).toBe(true)
    expect(entries.has(API_CACHE)).toBe(false)
  })

  it('allows a delayed revoke callback/matchAll to finish after start B without changing the persisted B epoch', async () => {
    const { storage } = await seeded()
    const delivery = deferred<void>()
    const messages: { target: string; state: unknown }[] = []
    const api = new OfflineApi(storage, vi.fn(async () => json('{}')), async (target, state) => {
      await delivery.promise
      messages.push({ target, state })
    }, vi.fn(async () => {}))
    const a = await api.current()
    const ending = api.end(true, a.epoch)
    const revoked = await api.current()
    const b = (await api.start(revoked.epoch))!
    delivery.resolve()
    await ending
    expect(messages).toEqual([{ target: a.epoch, state: expect.objectContaining({ epoch: revoked.epoch, ended: true }) }])
    expect(await api.current()).toEqual(b)
    // session.test exercises the receiving page's rejection of this already queued stale message.
  })

  it('routes SW-own diagnostics/push401 through durable revocation while public recovery remains network-only', async () => {
    const { storage, entries } = await seeded()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{"error":"unauthorized"}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/' } }))
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const before = await api.current()
    expect((await api.network(new Request('https://tasks.test/api/diagnostics', { method: 'POST' }))).status).toBe(401)
    const revoked = await api.current()
    expect(revoked.ended).toBe(true)
    expect(revoked.epoch).not.toBe(before.epoch)
    expect(entries.has(API_CACHE)).toBe(false)
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect(await restarted.current()).toEqual(revoked)
    expect((await restarted.network(new Request('https://tasks.test/api/reopen'))).status).toBe(302)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it.each(['headers', 'body'] as const)('serializes cookies when auth A stalls at %s, is revoked, then B completes', async (stall) => {
    vi.useFakeTimers()
    const { storage } = await seeded()
    let cookie = 'original'
    let arrived!: () => void
    const entered = new Promise<void>((resolve) => { arrived = resolve })
    const oldHeaders = deferred<Response>()
    const oldBody = deferred<Blob>()
    let oldSignal!: AbortSignal
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const req = input as Request
      if (req.url.endsWith('/api/auth/verify')) {
        if (!oldSignal) {
          oldSignal = req.signal
          arrived()
          const aborted = () => {
            const error = new DOMException('Aborted', 'AbortError')
            if (stall === 'headers') oldHeaders.reject(error)
            else oldBody.reject(error)
          }
          req.signal.addEventListener('abort', aborted, { once: true })
          if (stall === 'headers') return oldHeaders.promise
          cookie = 'A' // Set-Cookie is applied on receipt of headers, before the deferred body.
          const answer = json('{"me":{"id":"A"}}')
          vi.spyOn(answer, 'blob').mockReturnValue(oldBody.promise)
          return answer
        }
        cookie = 'B'
        return json('{"me":{"id":"B"}}')
      }
      return json(JSON.stringify({ me: { id: cookie } }))
    })
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const a = await api.current()
    const auth = (epoch: string) => new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: epoch } })
    const first = admittedAuth(api, auth(a.epoch)).catch((error: unknown) => error)
    await entered
    await api.end(false, a.epoch)
    const ended = await api.current()
    const second = admittedAuth(api, auth(ended.epoch))
    expect(fetcher).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS)
    expect(await first).toBeInstanceOf(DOMException)
    const accepted = await second
    expect(oldSignal.aborted).toBe(true)
    expect(accepted.headers.get(SESSION_EPOCH_HEADER)).toBe((await api.current()).epoch)
    expect((await api.current()).ended).toBe(false)
    expect(cookie).toBe('B')
    oldHeaders.resolve(json('{"me":{"id":"A"}}'))
    oldBody.resolve(new Blob(['{"me":{"id":"A"}}']))
    expect(await (await api.network(new Request('https://tasks.test/api/auth/me'))).json()).toEqual({ me: { id: 'B' } })
  })

  it('does not even send a second concurrent verify with an obsolete base epoch, so its Set-Cookie cannot overwrite the accepted identity', async () => {
    const { storage } = await seeded()
    const body = deferred<Blob>()
    let cookie = 'original'
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if ((input as Request).url.endsWith('/api/auth/verify')) {
        cookie = 'A'
        const response = json('{"me":{"id":"A"}}')
        vi.spyOn(response, 'blob').mockReturnValue(body.promise)
        return response
      }
      return json(JSON.stringify({ me: { id: cookie } }))
    })
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const before = await api.current()
    const request = () => new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: before.epoch } })
    const first = admittedAuth(api, request())
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const second = admittedAuth(api, request())
    expect(cookie).toBe('A') // Headers A were received; body A has not completed, and headers B have not been requested.
    expect(fetcher).toHaveBeenCalledTimes(1)
    body.resolve(new Blob(['{"me":{"id":"A"}}']))
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(401)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(await (await api.network(new Request('https://tasks.test/api/auth/me'))).json()).toEqual({ me: { id: 'A' } })
  })

  it('compensates an aborted active-state Cache.put from ended R before a worker restart', async () => {
    const { storage } = await seeded()
    const api = new OfflineApi(storage, vi.fn(async () => json('{"me":{"id":"B"}}')), vi.fn(async () => {}), vi.fn(async () => {}))
    await api.end()
    const ended = await api.current()
    const originalOpen = storage.open.bind(storage)
    const writing = deferred<void>()
    const finish = deferred<void>()
    vi.spyOn(storage, 'open').mockImplementation(async (name) => {
      const cache = await originalOpen(name)
      if (name !== SESSION_CACHE) return cache
      const originalPut = cache.put.bind(cache)
      cache.put = async (key, response) => {
        const saved = await response.clone().json() as { ended: boolean }
        if (!saved.ended) { writing.resolve(); await finish.promise }
        await originalPut(key, response)
      }
      return cache
    })
    const controller = new AbortController()
    const pending = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', {
      method: 'POST', headers: { [SESSION_EPOCH_HEADER]: ended.epoch }, signal: controller.signal,
    })).catch((error: unknown) => error)
    await writing.promise
    controller.abort()
    finish.resolve()
    expect(await pending).toBeInstanceOf(DOMException)
    const restarted = new OfflineApi(storage, vi.fn(), vi.fn(async () => {}), vi.fn(async () => {}))
    expect(await restarted.current()).toMatchObject({ ended: true, expired: true })
  })

  it('rejects protected requests while Set-Cookie B is installed but the auth body/CAS has not completed', async () => {
    const { storage } = await seeded()
    const body = deferred<Blob>()
    const headers = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async () => {
      const response = json('{"me":{"id":"B"}}')
      vi.spyOn(response, 'blob').mockReturnValue(body.promise)
      headers.resolve()
      return response
    })
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const a = await api.current()
    const auth = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: a.epoch } }))
    await headers.promise
    expect((await api.network(new Request('https://tasks.test/api/auth/me'))).status).toBe(503)
    expect((await api.snapshot(request(), () => {})).status).toBe(503)
    expect(fetcher).toHaveBeenCalledTimes(1)
    body.resolve(new Blob(['{"me":{"id":"B"}}']))
    expect((await auth).status).toBe(200)
  })

  it('changes the CAS epoch on explicit END even while already ended, so a pending retry cannot lift logout', async () => {
    const { storage } = await seeded()
    const body = deferred<Blob>()
    const response = json('{"me":{"id":"B"}}')
    vi.spyOn(response, 'blob').mockReturnValue(body.promise)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    await api.end()
    const ended = await api.current()
    const auth = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: ended.epoch } }))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(await api.end(false, ended.epoch)).toBe(true)
    const afterLogout = await api.current()
    expect(afterLogout.epoch).not.toBe(ended.epoch)
    body.resolve(new Blob(['{"me":{"id":"B"}}']))
    expect((await auth).status).toBe(401)
    expect((await api.current()).ended).toBe(true)
  })

  it('cancels only its owned first-controller bootstrap when logout arrives during the confirming me body', async () => {
    const { storage } = await seeded()
    const body = deferred<Blob>()
    const response = json('{"me":{"id":"u1"}}')
    vi.spyOn(response, 'blob').mockReturnValue(body.promise)
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response)
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const pending = api.bootstrap('first-auth', 'u1', 'https://tasks.test')
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    await api.cancelOwned('first-auth')
    body.resolve(new Blob(['{"me":{"id":"u1"}}']))
    expect(await pending).toBeNull()
    expect((await api.current()).ended).toBe(true)
    const restarted = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    expect((await restarted.current()).ended).toBe(true)
  })

  it('checks the auth barrier after an already in-flight protected JSON body finishes', async () => {
    const { storage } = await seeded()
    const readBody = deferred<Blob>()
    const authBody = deferred<Blob>()
    const readHeaders = deferred<void>()
    const authHeaders = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const auth = (input as Request).url.endsWith('/api/auth/verify')
      const response = json('{}')
      vi.spyOn(response, 'blob').mockReturnValue(auth ? authBody.promise : readBody.promise)
      if (auth) authHeaders.resolve(); else readHeaders.resolve()
      return response
    })
    const api = new OfflineApi(storage, fetcher, vi.fn(async () => {}), vi.fn(async () => {}))
    const a = await api.current()
    const read = api.network(new Request('https://tasks.test/api/tasks/t1'))
    await readHeaders.promise
    const auth = admittedAuth(api, new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: a.epoch } }))
    await authHeaders.promise
    readBody.resolve(new Blob(['{"task":"must not enter A"}']))
    expect((await read).status).toBe(503)
    authBody.resolve(new Blob(['{"me":{"id":"B"}}']))
    await auth
  })
})
