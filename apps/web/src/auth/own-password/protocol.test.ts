import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryCaches, originLocks } from '../../pwa/authTestSupport'
import { AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'

const success = { ok: true, reauthenticationRequired: true }
const values = { currentPassword: 'old password', newPassword: 'a new password', repeatPassword: 'a new password', factor: { code: '123456' } }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const user = { id: 'own', login: 'own.login', disabled: false }
let cleanup: (() => void)[] = []
class Socket {
  static opened: Socket[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  close = vi.fn()
  constructor() { Socket.opened.push(this) }
}
beforeEach(() => {
  vi.resetModules()
  cleanup = []
  Socket.opened = []
  const items = new Map<string, string>()
  vi.stubGlobal('localStorage', { get length() { return items.size }, key: (i: number) => [...items.keys()][i] ?? null, removeItem: (key: string) => { items.delete(key) }, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } })
  vi.stubGlobal('navigator', { locks: originLocks() })
  vi.stubGlobal('caches', memoryCaches().storage)
  const page = new EventTarget()
  vi.stubGlobal('window', { addEventListener: page.addEventListener.bind(page), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout })
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('location', { origin: 'https://tasks.test', protocol: 'https:', host: 'tasks.test' })
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal('fetch', vi.fn())
})
afterEach(() => { for (const close of cleanup) close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules() })

async function fixture(workerMode: boolean | 'legacy' = false, initial401?: 'proved' | 'unproved') {
  const session = await import('../../pwa/session')
  const { authPaused } = await import('../../pwa/authPause')
  const { nativeSessionOwner } = await import('../../pwa/sessionTransport')
  const { OwnPasswordFlow } = await import('./flow')
  const { ownPasswordApi } = await import('./api')
  const { LiveConnection } = await import('../../chat/useLive')
  await session.startSession()
  const epoch = session.sessionEpoch()
  let revoked = false
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let passwordPosts = 0
  const fetcher = vi.mocked(fetch).mockImplementation(async input => {
    const request = input as Request
    const path = new URL(request.url).pathname
    if (path === '/api/auth/own-password' && request.method === 'POST') {
      passwordPosts++
      if (passwordPosts === 1 && initial401) {
        const response = json({ error: 'unauthorized' }, 401)
        if (initial401 === 'proved') response.headers.set(AUTH_NOT_EXECUTED_HEADER, '1')
        return response
      }
      revoked = true // Server commits and closes all old sockets before this response is delivered.
      await held
      return json(success)
    }
    if (path === '/api/auth/refresh' && !revoked) return json({ userId: '11111111-1111-4111-8111-111111111111', sessionId: '22222222-2222-4222-8222-222222222222' })
    if (revoked) return json({ error: 'unauthorized' }, 401)
    return path === '/api/auth/own-password' ? json({ passwordSet: true, totpEnabled: true }) : json({ me: user })
  })
  const notice = vi.fn(() => { expect(authPaused(epoch)).toBe(true); expect(session.sessionEnded()).toBe(false) })
  const finished = vi.fn(async () => { expect(notice).toHaveBeenCalledOnce() })
  const workerMessages: string[] = []
  if (workerMode) {
    const { OfflineApi } = await import('../../pwa/offlineApi')
    const { packResponse, unpackRequest } = await import('../../pwa/sessionTransport')
    const { AUTH_BEGIN, AUTH_EFFECT_COMPLETE, SESSION_STATE, SESSION_ENDED, SESSION_CHANGE } = await import('../../pwa/shared')
    const { AUTH_EXCHANGE, AUTH_PROBE } = await import('../../pwa/cookieExchange')
    await nativeSessionOwner().current()
    const worker = new OfflineApi(caches, fetch, async () => {}, async () => {}, finished)
    await worker.current()
    const active = {
      postMessage(message: { type: string; id: string; epoch: string; expired?: boolean; request: Parameters<typeof unpackRequest>[0] }, ports?: MessagePort[]) {
        workerMessages.push(message.type)
        const port = ports?.[0]
        void (async () => {
          if (message.type === SESSION_STATE) port?.postMessage({ ...await worker.current(), ownPasswordEffectProtocol: workerMode === 'legacy' ? undefined : 1 })
          else if (message.type === AUTH_BEGIN) { const admitted = await worker.admit(message.id, message.epoch); port?.postMessage({ ...await worker.current(), admitted }) }
          else if (message.type === AUTH_EFFECT_COMPLETE) { await worker.completeEffect(message.id, message.epoch); port?.postMessage(await worker.current()) }
          else if (message.type === SESSION_ENDED) await worker.end(message.expired, message.epoch)
          else if (message.type === AUTH_PROBE) port?.postMessage({ response: await packResponse(await worker.probe(location.origin, message.epoch)) })
          else if (message.type === AUTH_EXCHANGE) {
            const request = unpackRequest(message.request, location.origin, new AbortController().signal)
            const response = SESSION_CHANGE.test(new URL(request.url).pathname) && request.method === 'POST'
              ? await worker.auth(request)
              : await worker.network(request)
            port?.postMessage({ response: await packResponse(response) })
          }
        })().catch(error => { port?.postMessage({ error: { name: 'TypeError', message: String(error) } }) }).finally(() => port?.close())
      },
    }
    // An uncontrolled page with an active worker must use its RPC owner for all protected traffic.
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: null, getRegistration: async () => ({ active }) } })
  }
  const flow = new OwnPasswordFlow(ownPasswordApi, user.id, notice)
  cleanup.push(() => flow.close())
  await flow.open()
  const live = new LiveConnection()
  cleanup.push(() => live.stop())
  live.subscribe(() => {})
  await vi.waitFor(() => expect(Socket.opened).toHaveLength(1))
  Socket.opened[0]!.onopen?.()
  return { session, epoch, authPaused, nativeSessionOwner, flow, live, notice, fetcher, release, finished, workerMessages }
}

describe('own-password coordinated HTTP effect with real session owner and live connection', () => {
  it('requires an update before admitting a password write through a legacy worker, with no native bypass', async () => {
    const f = await fixture('legacy')
    await f.flow.submit(values)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'form', busy: false, issue: { kind: 'unavailable', message: expect.stringContaining('Обновите приложение') } })
    expect(f.fetcher.mock.calls.some(([input]) => (input as Request).method === 'POST')).toBe(false)
    expect(f.workerMessages).not.toContain('TM_AUTH_BEGIN')
    expect(f.workerMessages).not.toContain('TM_AUTH_EFFECT_COMPLETE')
    expect(f.authPaused(f.epoch)).toBe(false)
    expect((await f.nativeSessionOwner().current()).authIds).toEqual([])
    expect(f.session.sessionEnded()).toBe(false)
    expect(f.notice).not.toHaveBeenCalled()
  })
  it.each([[false, false], [false, true], [true, false], [true, true]])('delivers held success before probes: worker=%s, closed screen=%s', async (worker, close) => {
    const f = await fixture(worker)
    const pending = f.flow.submit(values)
    await vi.waitFor(() => expect(f.fetcher.mock.calls.some(([input]) => (input as Request).method === 'POST')).toBe(true))
    expect(f.authPaused(f.epoch)).toBe(true)
    expect(Socket.opened[0]!.close).toHaveBeenCalledOnce()
    if (close) f.flow.close()
    f.live.retryNow()
    expect(Socket.opened).toHaveLength(1)
    // Another protected probe cannot observe the revoked server session before the response owner.
    expect((await f.nativeSessionOwner().probe(location.origin, f.epoch)).status).toBe(503)
    expect(f.session.sessionEnded()).toBe(false)
    f.release(); await pending
    expect(f.notice).toHaveBeenCalledExactlyOnceWith('password-changed')
    if (worker) expect(f.finished).toHaveBeenCalledOnce()
    expect(f.session.sessionEnded()).toBe(true)
    expect(f.authPaused(f.epoch)).toBe(false)
    expect((await f.nativeSessionOwner().current()).authIds).toEqual([])
    expect(f.fetcher.mock.calls.filter(([input]) => (input as Request).method === 'POST')).toHaveLength(1)
    f.live.stop(); f.flow.close()
  })

  it('does not publish or revoke a different epoch when its old committed response arrives late', async () => {
    const f = await fixture()
    const pending = f.flow.submit(values)
    await vi.waitFor(() => expect(f.authPaused(f.epoch)).toBe(true))
    f.session.endSession(false, false, f.epoch)
    await f.session.startSession()
    const next = f.session.sessionEpoch()
    f.release(); await pending
    expect(f.notice).not.toHaveBeenCalled()
    expect(f.session.sessionEpoch()).toBe(next)
    expect(f.session.sessionEnded()).toBe(false)
    f.live.stop(); f.flow.close()
  })

  it.each([false, true])('preserves refresh and safely replays only a server-proven unexecuted effect: worker=%s', async worker => {
    const f = await fixture(worker, 'proved')
    const pending = f.flow.submit(values)
    const posts = () => f.fetcher.mock.calls.filter(([input]) => new URL((input as Request).url).pathname === '/api/auth/own-password' && (input as Request).method === 'POST')
    await vi.waitFor(() => expect(posts()).toHaveLength(2))
    expect(f.authPaused(f.epoch)).toBe(true)
    expect(f.session.sessionEnded()).toBe(false)
    f.release(); await pending
    expect(f.notice).toHaveBeenCalledOnce()
    expect(posts()).toHaveLength(2)
    expect(f.fetcher.mock.calls.filter(([input]) => new URL((input as Request).url).pathname === '/api/auth/refresh')).toHaveLength(1)
    expect(f.session.sessionEnded()).toBe(true)
    f.live.stop(); f.flow.close()
  })

  it('refreshes but never repeats a POST without proof that it was unexecuted', async () => {
    const f = await fixture(false, 'unproved')
    await f.flow.submit(values)
    const posts = f.fetcher.mock.calls.filter(([input]) => new URL((input as Request).url).pathname === '/api/auth/own-password' && (input as Request).method === 'POST')
    expect(posts).toHaveLength(1)
    expect(f.notice).not.toHaveBeenCalled()
    expect(f.session.sessionEnded()).toBe(false)
    expect(f.flow.getSnapshot()).toMatchObject({ phase: 'login' })
    expect((await f.nativeSessionOwner().current()).authIds).toEqual([])
    f.live.stop(); f.flow.close()
  })

  it('bounds an abandoned response owner, rejects a foreign ACK and releases the cookie lock without publishing success', async () => {
    const f = await fixture()
    f.live.stop(); f.flow.close()
    const { AUTH_EFFECT_ACK_TIMEOUT_MS } = await import('../../pwa/offlineApi')
    const { AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER } = await import('../../pwa/shared')
    const { COOKIE_EXCHANGE_LOCK } = await import('../../pwa/cookieExchange')
    const api = f.nativeSessionOwner(), id = crypto.randomUUID()
    vi.useFakeTimers()
    expect(await api.admit(id, f.epoch)).toBe(true)
    const response = api.auth(new Request('https://tasks.test/api/auth/own-password', {
      method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: f.epoch }, body: JSON.stringify(values),
    }))
    f.release()
    expect(await (await response).json()).toEqual(success)
    await api.completeEffect(id, 'foreign-epoch')
    expect((await api.current()).authIds).toEqual([id])
    expect(f.session.sessionEnded()).toBe(false)
    await vi.advanceTimersByTimeAsync(AUTH_EFFECT_ACK_TIMEOUT_MS + 1)
    expect(f.session.sessionEnded()).toBe(true)
    expect((await api.current()).authIds).toEqual([])
    await expect(navigator.locks.request(COOKIE_EXCHANGE_LOCK, () => 'released')).resolves.toBe('released')
    expect(f.notice).not.toHaveBeenCalled()
  })
})
