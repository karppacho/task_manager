import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_COOKIE_STATE_HEADER } from '@task-manager/shared/model'
import { OfflineApi, SESSION_CACHE, AUTH_TIMEOUT_MS } from './offlineApi'
import { API_CACHE, AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER } from './shared'
import { nativeSessionOwner } from './sessionTransport'
import { beginAuthPause, hasAuthPause } from './authPause'
import { memoryCaches, originLocks } from './authTestSupport'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
beforeEach(() => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', { get length() { return store.size }, key: (i: number) => [...store.keys()][i] ?? null, getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value) }, removeItem: (key: string) => { store.delete(key) } })
  vi.stubGlobal('navigator', { locks: originLocks() })
  vi.stubGlobal('caches', memoryCaches().storage)
  vi.stubGlobal('location', { origin: 'https://tasks.test' })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('durable cookie barrier between two already existing native owners', () => {
  it('a second page handshake preserves the live pause and refuses private dispatch after Set-Cookie before the auth body', async () => {
    const body = deferred<Blob>()
    let cookie = USER_A
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if ((input as Request).url.endsWith('/auth/verify')) {
        cookie = USER_B // Real browsers install Set-Cookie before the complete auth body is visible.
        const response = json({ me: { id: USER_B } })
        vi.spyOn(response, 'blob').mockReturnValue(body.promise)
        return response
      }
      return json({ me: { id: cookie }, private: cookie })
    })
    vi.stubGlobal('fetch', fetcher)
    const first = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    const initial = await first.current()
    localStorage.setItem('tm-session-state', JSON.stringify(initial))
    const second = nativeSessionOwner()
    await second.current() // Both owners predate the exchange; initialization cannot hide the race by waiting for its mutex.
    await (await caches.open(API_CACHE)).put('https://tasks.test/api/workspace', json({ me: { id: USER_A }, tasks: ['A'] }))
    const id = beginAuthPause(initial.epoch)
    expect(await first.admit(id, initial.epoch)).toBe(true)
    const login = first.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: initial.epoch } }))
    await vi.waitFor(() => expect(cookie).toBe(USER_B))
    const session = await import('./session')
    await session.synchronizeSession()
    expect((await second.current()).authIds).toContain(id)
    expect(hasAuthPause(id, initial.epoch)).toBe(true)
    for (const method of ['GET', 'POST']) {
      expect((await second.network(new Request('https://tasks.test/api/tasks', { method }))).status).toBe(503)
    }
    expect((await second.snapshot(new Request('https://tasks.test/api/workspace'), () => {})).status).toBe(503)
    expect(fetcher).toHaveBeenCalledOnce() // No request was authorized as A while carrying B's cookie.
    body.resolve(new Blob([JSON.stringify({ me: { id: USER_B } })]))
    expect((await login).status).toBe(200)
    expect(await second.current()).toMatchObject({ ended: false, userId: USER_B, authIds: [] })
    expect((await second.current()).epoch).not.toBe(initial.epoch)
    expect((await second.network(new Request('https://tasks.test/api/tasks'))).status).toBe(200)
  })

  it('refuses publication and cache writes of a private body started before another owner dispatches auth', async () => {
    const privateBody = deferred<Blob>(), authBody = deferred<Blob>()
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const auth = (input as Request).url.endsWith('/auth/verify')
      const response = json(auth ? { me: { id: USER_B } } : { me: { id: USER_A }, tasks: ['late A'] })
      vi.spyOn(response, 'blob').mockReturnValue(auth ? authBody.promise : privateBody.promise)
      return response
    })
    const first = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    const initial = await first.current()
    const second = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    await second.current()
    const read = second.snapshot(new Request('https://tasks.test/api/workspace'), () => {})
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    const id = crypto.randomUUID()
    await first.admit(id, initial.epoch)
    const login = first.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: initial.epoch } }))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    privateBody.resolve(new Blob([JSON.stringify({ me: { id: USER_A }, tasks: ['late A'] })]))
    expect((await read).status).toBe(503)
    expect(await (await caches.open(API_CACHE)).match('https://tasks.test/api/workspace')).toBeUndefined()
    authBody.resolve(new Blob([JSON.stringify({ me: { id: USER_B } })]))
    await login
  })

  it('releasing one failed auth never overwrites another owner prepared admission', async () => {
    const first = new OfflineApi(caches, async () => {
      const response = json({ error: 'invalid_code' }, 400)
      response.headers.set(AUTH_COOKIE_STATE_HEADER, 'unchanged')
      return response
    }, async () => {}, async () => {})
    const state = await first.current(), second = new OfflineApi(caches, async () => json({}), async () => {}, async () => {})
    await second.current()
    const own = crypto.randomUUID(), foreign = crypto.randomUUID()
    await first.admit(own, state.epoch)
    await second.admit(foreign, state.epoch)
    expect((await first.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [AUTH_PAUSE_HEADER]: own, [SESSION_EPOCH_HEADER]: state.epoch } }))).status).toBe(400)
    expect((await first.current()).authIds).toEqual([foreign])
    expect((await second.current()).authIds).toEqual([foreign])
  })

  it('a cancelled in-flight owner cannot publish and preserves a durable quarantine after restart', async () => {
    const body = deferred<Blob>()
    const fetcher = vi.fn<typeof fetch>(async () => { const response = json({ me: { id: USER_B } }); vi.spyOn(response, 'blob').mockReturnValue(body.promise); return response })
    const first = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    const state = await first.current(), second = new OfflineApi(caches, async () => json({}), async () => {}, async () => {})
    await second.current()
    const id = crypto.randomUUID()
    await first.admit(id, state.epoch)
    const login = first.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: state.epoch } }))
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect((await second.current()).authIds).toContain(id)
    await first.cancelOwned(id)
    expect((await second.network(new Request('https://tasks.test/api/tasks'))).status).toBe(503)
    body.resolve(new Blob([JSON.stringify({ me: { id: USER_B } })]))
    expect((await login).status).toBe(401)
    expect(await new OfflineApi(caches, async () => json({}), async () => {}, async () => {}).current()).toMatchObject({ epoch: state.epoch, ended: false, authIds: [id] })
  })

  it('a free cookie mutex identifies an orphan dispatched start; only an expired prepared orphan is removed', async () => {
    vi.useFakeTimers()
    const api = new OfflineApi(caches, async () => json({}), async () => {}, async () => {})
    const initial = await api.current(), cache = await caches.open(SESSION_CACHE)
    const admission = { owner: 'gone document', epoch: initial.epoch, phase: 'prepared' as const, expiresAt: Date.now() + AUTH_TIMEOUT_MS }
    await cache.put('/api/.session-state', json({ ...initial, authEntries: { orphan: admission } }))
    expect((await api.current()).authIds).toEqual(['orphan'])
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 1)
    expect(await api.current()).toMatchObject({ epoch: initial.epoch, ended: false, authIds: [] })
    await cache.put('/api/.session-state', json({ ...initial, authEntries: { orphan: { ...admission, phase: 'dispatched' } } }))
    expect(await new OfflineApi(caches, async () => json({}), async () => {}, async () => {}).current()).toMatchObject({ epoch: initial.epoch, ended: false, authIds: ['orphan'] })
  })

  it('a live caller cannot dispatch an admission another owner already reconciled as expired', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ me: { id: USER_B } }))
    const first = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    const initial = await first.current(), second = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    await second.current()
    const id = crypto.randomUUID()
    await first.admit(id, initial.epoch)
    const cache = await caches.open(SESSION_CACHE), saved = await cache.match('/api/.session-state')
    const durable = await saved!.json()
    durable.authEntries[id].expiresAt = Date.now() - 1
    await cache.put('/api/.session-state', json(durable))
    expect((await second.current()).authIds).toEqual([])
    const response = await first.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [AUTH_PAUSE_HEADER]: id, [SESSION_EPOCH_HEADER]: initial.epoch } }))
    expect(response.status).toBe(401)
    expect(fetcher).not.toHaveBeenCalled()
    expect(await first.current()).toMatchObject({ epoch: initial.epoch, ended: false, authIds: [] })
  })
})
