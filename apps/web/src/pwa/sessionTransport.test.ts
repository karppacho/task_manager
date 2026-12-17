import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activeSessionWorker, nativeSessionOwner, packResponse, probeSession, sessionFetch, unpackRequest } from './sessionTransport'
import { AUTH_EXCHANGE, AUTH_PROBE, AUTH_RPC_ABORT, COOKIE_EXCHANGE_LOCK } from './cookieExchange'
import { AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER } from './shared'
import { memoryCaches, originLocks } from './authTestSupport'
import { OfflineApi } from './offlineApi'

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
beforeEach(() => {
  vi.stubGlobal('navigator', { locks: originLocks() })
  vi.stubGlobal('location', { origin: 'https://tasks.test' })
  vi.stubGlobal('caches', memoryCaches().storage)
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('one cookie exchange owner across controller and installation boundaries', () => {
  it('an uncontrolled page sends auth to the active worker instead of a second native fetch queue', async () => {
    const postMessage = vi.fn((message: { type: string; request: { url: string } }, ports: MessagePort[]) => {
      expect(message.type).toBe(AUTH_EXCHANGE)
      expect(message.request.url).toBe('https://tasks.test/api/auth/verify')
      void packResponse(json({ me: { id: 'B' } })).then((response) => { ports[0]!.postMessage({ response }); ports[0]!.close() })
    })
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: null, getRegistration: async () => ({ active: { postMessage } }) } })
    const response = await sessionFetch(new Request('https://tasks.test/api/auth/verify', { method: 'POST', body: '{}' }))
    expect(await response.json()).toEqual({ me: { id: 'B' } })
    expect(fetch).not.toHaveBeenCalled()
    expect(postMessage).toHaveBeenCalledOnce()
  })

  it('a controlled request uses the worker fetch route without holding the origin cookie mutex in the page', async () => {
    const worker = { postMessage: vi.fn() }
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: worker } })
    vi.mocked(fetch).mockImplementation(async () => {
      // This would deadlock if the window held the same lock while the worker needs to own it.
      return navigator.locks.request(COOKIE_EXCHANGE_LOCK, () => json({ ok: true }))
    })
    expect((await sessionFetch(new Request('https://tasks.test/api/tasks'))).status).toBe(200)
    expect(worker.postMessage).not.toHaveBeenCalled()
  })

  it('does not bypass an old active worker with native cookie fetch when its RPC is unavailable', async () => {
    vi.useFakeTimers()
    const postMessage = vi.fn((_message: object, ports: MessagePort[]) => { ports[0]!.onmessage = () => {} })
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: null, getRegistration: async () => ({ active: { postMessage } }) } })
    const pending = sessionFetch(new Request('https://tasks.test/api/auth/refresh', { method: 'POST' }))
    const observed = pending.catch((error: unknown) => error)
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(20_001)
    expect(await observed).toBeInstanceOf(TypeError)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('cancellation reaches the worker port and never starts a fallback cookie request', async () => {
    const cancelled = vi.fn()
    const postMessage = vi.fn((_message: object, ports: MessagePort[]) => {
      ports[0]!.onmessage = (event) => { cancelled(event.data.type); ports[0]!.close() }
    })
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: null, getRegistration: async () => ({ active: { postMessage } }) } })
    const controller = new AbortController()
    const pending = probeSession('accepted-A', controller.signal)
    const observed = pending.catch((error: unknown) => error)
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
    expect(postMessage.mock.calls[0]![0]).toEqual({ type: AUTH_PROBE, epoch: 'accepted-A' })
    controller.abort()
    expect(await observed).toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledWith(AUTH_RPC_ABORT))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('native login and an activating worker share the accepted epoch and clean admission journal', async () => {
    const api = nativeSessionOwner()
    const initial = await api.current()
    let release!: (response: Response) => void
    vi.mocked(fetch).mockImplementation(() => new Promise<Response>((resolve) => { release = resolve }))
    const id = crypto.randomUUID()
    const login = sessionFetch(new Request('https://tasks.test/api/auth/verify', {
      method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: initial.epoch }, body: '{}',
    }))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const worker = new OfflineApi(caches, fetch, async () => {}, async () => {})
    release(json({ me: { id: 'new owner' } }))
    const response = await login
    const active = await worker.current()
    expect(response.headers.get(SESSION_EPOCH_HEADER)).toBe(active.epoch)
    expect(active).toMatchObject({ userId: 'new owner', ended: false, authIds: [], protocol: 2 })
  })

  it('rejects an RPC request outside the worker origin and keeps files reconstructable inside it', async () => {
    const signal = new AbortController().signal
    expect(() => unpackRequest({ url: 'https://other.test/api/auth/refresh', method: 'POST', headers: [] }, 'https://tasks.test', signal)).toThrow(TypeError)
    const request = unpackRequest({ url: 'https://tasks.test/api/tasks', method: 'POST', headers: [['Content-Type', 'application/json']], body: new Blob(['{"title":"same"}']) }, 'https://tasks.test', signal)
    expect(request.credentials).toBe('same-origin')
    expect(await request.text()).toBe('{"title":"same"}')
    expect(await activeSessionWorker()).toBeNull()
  })
})
