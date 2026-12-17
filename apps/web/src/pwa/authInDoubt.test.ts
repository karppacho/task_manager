import { AUTH_COOKIE_STATE_HEADER } from '@task-manager/shared/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OfflineApi, SESSION_CACHE } from './offlineApi'
import { API_CACHE, AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER, SESSION_STALE_HEADER, isSessionState } from './shared'
import { memoryCaches, originLocks } from './authTestSupport'

const ORIGIN = 'https://tasks.test'
const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const FAMILY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FAMILY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const json = (body: unknown, status = 200, proof?: 'issued' | 'unchanged') => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(proof ? { [AUTH_COOKIE_STATE_HEADER]: proof } : {}) } })
const privateRequest = (method = 'GET') => new Request(`${ORIGIN}/api/workspace`, { method })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function fixture(fetcher: typeof fetch, knownFamily = false) {
  const memory = memoryCaches(), revoked = vi.fn(async () => {})
  const initial = { epoch: 'accepted-A', ended: false, expired: false, userId: USER_A, ...(knownFamily ? { sessionId: FAMILY_A } : {}) }
  const first = new OfflineApi(memory.storage, fetcher, revoked, async () => {}, undefined, initial)
  await first.current()
  const second = new OfflineApi(memory.storage, fetcher, revoked, async () => {})
  await second.current() // These are two owners which already exist before auth dispatch.
  await (await memory.storage.open(API_CACHE)).put(`${ORIGIN}/api/workspace`, json({ me: { id: USER_A }, tasks: ['private A'] }))
  return { ...memory, first, second, initial, revoked }
}
async function signIn(api: OfflineApi, epoch: string, signal?: AbortSignal) {
  const id = crypto.randomUUID()
  expect(await api.admit(id, epoch)).toBe(true)
  return { id, response: api.auth(new Request(`${ORIGIN}/api/auth/verify`, { method: 'POST', signal, headers: { [SESSION_EPOCH_HEADER]: epoch, [AUTH_PAUSE_HEADER]: id } })) }
}
async function expectCacheA(storage: CacheStorage) {
  expect(await (await (await storage.open(API_CACHE)).match(`${ORIGIN}/api/workspace`))!.json()).toEqual({ me: { id: USER_A }, tasks: ['private A'] })
}
beforeEach(() => vi.stubGlobal('navigator', { locks: originLocks() }))
afterEach(() => vi.unstubAllGlobals())

describe('a dispatched SESSION_START with an uncertain cookie outcome', () => {
  it.each([
    ['network', 401], ['network', 500], ['snapshot', 401], ['snapshot', 500],
  ] as const)('a delayed A%s request cannot run B recovery even if the hidden server gate would return%s', async (path, status) => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ error: status === 401 ? 'unauthorized' : 'internal' }, status))
    const f = await fixture(fetcher)
    const stateB = { epoch: 'accepted-B', userId: USER_B, sessionId: FAMILY_B, ended: false, expired: false,
      authEntries: { uncertainB: { owner: 'B exchange', epoch: 'accepted-B', phase: 'in-doubt', expiresAt: 0 } } }
    await (await f.storage.open(SESSION_CACHE)).put('/api/.session-state', json(stateB))
    await (await f.storage.open(API_CACHE)).put(`${ORIGIN}/api/workspace`, json({ me: { id: USER_B }, tasks: ['private B'] }))
    const before = await f.second.current()
    const stale = new Request(privateRequest(), { headers: { [SESSION_EPOCH_HEADER]: f.initial.epoch } })
    const response = path === 'network' ? await f.second.network(stale) : await f.second.snapshot(stale, () => {})
    expect(response.status).toBe(401)
    expect(response.headers.get(SESSION_STALE_HEADER)).toBe('1')
    expect(fetcher).not.toHaveBeenCalled()
    expect(f.revoked).not.toHaveBeenCalled()
    expect(await f.second.current()).toEqual(before)
    expect(await (await (await f.storage.open(API_CACHE)).match(`${ORIGIN}/api/workspace`))!.json()).toEqual({ me: { id: USER_B }, tasks: ['private B'] })
  })

  it.each(['abort-put', 'reject-put'] as const)('preserves active A and its warm cache on%s while B journal publication is still guarded', async (failure) => {
    const writing = deferred<void>(), finish = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async () => json({ me: { id: USER_B } }, 200, 'issued'))
    const f = await fixture(fetcher)
    const open = f.storage.open.bind(f.storage)
    let held = false
    vi.spyOn(f.storage, 'open').mockImplementation(async (name) => {
      const cache = await open(name)
      if (name !== SESSION_CACHE) return cache
      const put = cache.put.bind(cache)
      cache.put = async (key, response) => {
        const next = await response.clone().json()
        if (!held && next.userId === USER_B && next.epoch !== f.initial.epoch && !next.ended) {
          held = true
          await put(key, response) // Expose the candidate to the second owner before put has resolved.
          writing.resolve()
          await finish.promise
          if (failure === 'reject-put') throw new TypeError('journal put failed after dispatch')
        } else await put(key, response)
      }
      return cache
    })
    const controller = new AbortController(), login = await signIn(f.first, f.initial.epoch, controller.signal)
    const outcome = login.response.catch((error: unknown) => error)
    await writing.promise
    expect(await f.second.current()).toMatchObject({ userId: USER_B, authIds: [login.id] })
    expect((await f.second.network(privateRequest())).status).toBe(503)
    expect((await f.second.snapshot(privateRequest(), () => {})).status).toBe(503)
    await expectCacheA(f.storage)
    if (failure === 'abort-put') controller.abort()
    finish.resolve()
    expect(await outcome).toBeInstanceOf(failure === 'abort-put' ? DOMException : TypeError)
    expect(await f.second.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, userId: USER_A, authIds: [login.id] })
    expect((await f.second.network(privateRequest())).status).toBe(503)
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, userId: USER_A, authIds: [login.id] })
    expect((await restarted.snapshot(privateRequest(), () => {})).status).toBe(503)
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('a failed cache delete after the commit point retains the durable guard while old A data still exists', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => (input as Request).url.endsWith('/auth/verify')
      ? json({ me: { id: USER_B } }, 200, 'issued') : json({ private: 'B' }))
    const f = await fixture(fetcher), remove = f.storage.delete.bind(f.storage)
    let failDelete = true
    vi.spyOn(f.storage, 'delete').mockImplementation(async (name) => {
      if (name === API_CACHE && failDelete) throw new TypeError('cache delete failed')
      return remove(name)
    })
    const login = await signIn(f.first, f.initial.epoch)
    await expect(login.response).rejects.toThrow('cache delete failed')
    const state = await f.second.current()
    expect(state).toMatchObject({ ended: false, userId: USER_B, authIds: [login.id] })
    expect(state.epoch).not.toBe(f.initial.epoch) // The guard succeeded: this is a confirmed B, with cache cleanup still pending.
    await expectCacheA(f.storage)
    expect((await f.second.network(privateRequest())).status).toBe(503)
    expect((await f.second.snapshot(privateRequest(), () => {})).status).toBe(503)
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: state.epoch, authIds: [login.id] })
    expect((await restarted.snapshot(privateRequest(), () => {})).status).toBe(503)
    expect(fetcher).toHaveBeenCalledOnce()
    failDelete = false
    const next = await signIn(f.second, state.epoch)
    expect((await next.response).status).toBe(200)
    expect(await f.first.current()).toMatchObject({ ended: false, userId: USER_B, authIds: [] })
    expect(f.entries.has(API_CACHE)).toBe(false)
    expect(await (await f.first.network(privateRequest())).json()).toEqual({ private: 'B' })
  })

  it('a late abort after the final guard cannot roll committed B back to A after deleting A snapshots', async () => {
    const deleting = deferred<void>(), finish = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async (input) => (input as Request).url.endsWith('/auth/verify')
      ? json({ me: { id: USER_B } }, 200, 'issued') : json({ private: 'B' }))
    const f = await fixture(fetcher), remove = f.storage.delete.bind(f.storage)
    vi.spyOn(f.storage, 'delete').mockImplementation(async (name) => {
      if (name === API_CACHE) { deleting.resolve(); await finish.promise }
      return remove(name)
    })
    const controller = new AbortController(), login = await signIn(f.first, f.initial.epoch, controller.signal)
    const outcome = login.response.catch((error: unknown) => error)
    await deleting.promise // The complete B body, journal put and last abort guard already succeeded.
    controller.abort()
    expect((await f.second.snapshot(privateRequest(), () => {})).status).toBe(503)
    await expectCacheA(f.storage)
    finish.resolve()
    expect(await outcome).toBeInstanceOf(DOMException)
    expect(await f.second.current()).toMatchObject({ ended: false, userId: USER_B, authIds: [] })
    expect((await f.second.current()).epoch).not.toBe(f.initial.epoch)
    expect(f.entries.has(API_CACHE)).toBe(false)
    expect(await (await f.second.network(privateRequest())).json()).toEqual({ private: 'B' })
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('refuses a pre-existing private body after a different owner finishes an uncertain cookie exchange', async () => {
    const body = deferred<Blob>(), entered = deferred<void>()
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if ((input as Request).url.endsWith('/auth/verify')) return json({ error: 'internal' }, 500, 'issued')
      const response = json({ me: { id: USER_A }, tasks: ['late A'] })
      vi.spyOn(response, 'blob').mockReturnValue(body.promise)
      entered.resolve()
      return response
    })
    const f = await fixture(fetcher)
    const read = f.second.snapshot(privateRequest(), () => {})
    await entered.promise
    const login = await signIn(f.first, f.initial.epoch)
    await login.response
    body.resolve(new Blob([JSON.stringify({ me: { id: USER_A }, tasks: ['late A'] })]))
    expect((await read).status).toBe(503)
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each(['issued500', 'unmarked500', 'html200', 'html-with-json-header', 'partial-json'] as const)('quarantines%s across two existing owners and restart without publishing B under A', async (kind) => {
    let cookie = USER_A
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if (!(input as Request).url.endsWith('/auth/verify')) return json({ me: { id: cookie }, tasks: ['private B'] })
      cookie = USER_B
      if (kind === 'issued500' || kind === 'unmarked500') return json({ error: 'internal' }, 500, kind === 'issued500' ? 'issued' : undefined)
      if (kind === 'partial-json') return new Response('{"error":', { status: 400, headers: { 'Content-Type': 'application/json', [AUTH_COOKIE_STATE_HEADER]: 'unchanged' } })
      return new Response('<html>proxy</html>', { status: kind === 'html200' ? 200 : 503, headers: { 'Content-Type': kind === 'html200' ? 'text/html' : 'application/json', [AUTH_COOKIE_STATE_HEADER]: 'unchanged' } })
    })
    const f = await fixture(fetcher), login = await signIn(f.first, f.initial.epoch)
    await login.response
    expect(cookie).toBe(USER_B)
    expect(await f.second.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, userId: USER_A, authIds: [login.id] })
    expect((await f.second.network(privateRequest())).status).toBe(503)
    expect((await f.second.network(privateRequest('POST'))).status).toBe(503)
    expect((await f.second.snapshot(privateRequest(), () => {})).status).toBe(503)
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [login.id] })
    expect((await restarted.network(privateRequest())).status).toBe(503)
    expect(fetcher).toHaveBeenCalledOnce()
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it.each([400, 410, 503])('only a complete unchanged JSON%s releases its own entry and leaves A usable', async (status) => {
    const fetcher = vi.fn<typeof fetch>(async (input) => (input as Request).url.endsWith('/auth/verify') ? json({ error: 'validation' }, status, 'unchanged') : json({ me: { id: USER_A } }))
    const f = await fixture(fetcher), login = await signIn(f.first, f.initial.epoch)
    expect((await login.response).status).toBe(status)
    expect(await f.second.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [] })
    expect((await f.second.network(privateRequest())).status).toBe(200)
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it.each([400, 410, 503])('does not infer unchanged cookies from a%s status alone', async (status) => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ error: 'validation' }, status))
    const f = await fixture(fetcher), login = await signIn(f.first, f.initial.epoch)
    await login.response
    expect((await f.second.network(privateRequest())).status).toBe(503)
    expect((await f.second.current()).authIds).toContain(login.id)
    expect(fetcher).toHaveBeenCalledOnce()
    await expectCacheA(f.storage)
  })

  it.each(['headers', 'partial-body'] as const)('keeps cookies serialized on an abort at%s and preserves A after the actual fetch/body settles', async (stage) => {
    const pending = deferred<Response>(), body = deferred<Blob>(), entered = deferred<void>(), reading = deferred<void>()
    let cookie = USER_A, calls = 0
    const fetcher = vi.fn<typeof fetch>(async () => {
      calls++
      if (calls > 1) { cookie = USER_B; return json({ me: { id: USER_B } }, 200, 'issued') }
      cookie = USER_B // Simulates browser cookie installation even if fetch has not delivered its Response yet.
      entered.resolve()
      if (stage === 'headers') return pending.promise
      const response = json({ me: { id: USER_B } }, 200, 'issued')
      vi.spyOn(response, 'blob').mockImplementation(() => { reading.resolve(); return body.promise })
      return response
    })
    const f = await fixture(fetcher), controller = new AbortController()
    const first = await signIn(f.first, f.initial.epoch, controller.signal)
    const outcome = first.response.catch((error: unknown) => error)
    await entered.promise
    if (stage === 'partial-body') await reading.promise
    controller.abort()
    await f.first.cancelOwned(first.id)
    const next = await signIn(f.second, f.initial.epoch)
    expect((await f.first.network(privateRequest())).status).toBe(503)
    expect(fetcher).toHaveBeenCalledOnce()
    await expectCacheA(f.storage)
    if (stage === 'headers') pending.reject(new DOMException('Aborted', 'AbortError'))
    else body.reject(new DOMException('Aborted', 'AbortError'))
    expect(await outcome).toBeInstanceOf(DOMException)
    expect((await next.response).status).toBe(200)
    expect(await f.first.current()).toMatchObject({ ended: false, userId: USER_B, authIds: [] })
    expect((await f.first.current()).epoch).not.toBe(f.initial.epoch)
    expect(cookie).toBe(USER_B)
  })

  it('turns legacy orphan dispatched entries into durable doubt, without a TTL or restart purging A', async () => {
    const fetcher = vi.fn<typeof fetch>(), f = await fixture(fetcher)
    const cache = await f.storage.open(SESSION_CACHE)
    await cache.put('/api/.session-state', json({ ...f.initial, authIds: ['old-owner'], authStarted: ['old-owner'] }))
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: ['old-owner'] })
    const saved = await (await cache.match('/api/.session-state'))!.json()
    expect(isSessionState(saved)).toBe(true)
    expect(saved.authEntries['old-owner'].phase).toBe('in-doubt')
    expect((await restarted.network(privateRequest())).status).toBe(503)
    await expectCacheA(f.storage)
    expect(fetcher).not.toHaveBeenCalled()
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('absence of Web Locks cannot release a saved legacy dispatched barrier or purge its accepted snapshots', async () => {
    const fetcher = vi.fn<typeof fetch>(), f = await fixture(fetcher)
    await (await f.storage.open(SESSION_CACHE)).put('/api/.session-state', json({ ...f.initial, authIds: ['old-owner'], authStarted: ['old-owner'] }))
    vi.stubGlobal('navigator', {})
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: ['old-owner'] })
    expect((await restarted.network(privateRequest())).status).toBe(503)
    await expectCacheA(f.storage)
    expect(fetcher).not.toHaveBeenCalled()
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('an unknown-family quarantine permits an explicit new sign-in and changes identity only on its complete success', async () => {
    let calls = 0
    const fetcher = vi.fn<typeof fetch>(async () => ++calls === 1 ? json({ error: 'internal' }, 500, 'issued') : json({ me: { id: USER_A } }, 200, 'issued'))
    const f = await fixture(fetcher), old = await signIn(f.first, f.initial.epoch)
    await old.response
    await expectCacheA(f.storage)
    const next = await signIn(f.second, f.initial.epoch)
    expect((await next.response).status).toBe(200)
    const accepted = await f.first.current()
    expect(accepted).toMatchObject({ ended: false, userId: USER_A, authIds: [] })
    expect(accepted.epoch).not.toBe(f.initial.epoch) // Same user, but this is a new explicit identity/family.
    expect(f.entries.has(API_CACHE)).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('a safe failed new sign-in cannot release an older uncertain exchange', async () => {
    let calls = 0
    const fetcher = vi.fn<typeof fetch>(async () => ++calls === 1 ? json({ error: 'internal' }, 500, 'issued') : json({ error: 'invalid_code' }, 400, 'unchanged'))
    const f = await fixture(fetcher), old = await signIn(f.first, f.initial.epoch)
    await old.response
    const next = await signIn(f.second, f.initial.epoch)
    expect((await next.response).status).toBe(400)
    expect(await f.first.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [old.id] })
    expect((await f.second.network(privateRequest())).status).toBe(503)
    await expectCacheA(f.storage)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('an explicit logout ends an unknown-family quarantine without adopting the unread new identity', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => (input as Request).url.endsWith('/auth/logout') ? json({ ok: true }) : json({ error: 'internal' }, 500, 'issued'))
    const f = await fixture(fetcher), login = await signIn(f.first, f.initial.epoch)
    await login.response
    expect((await f.second.auth(new Request(`${ORIGIN}/api/auth/logout`, { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: f.initial.epoch } }))).status).toBe(200)
    expect(await f.first.current()).toMatchObject({ ended: true, authIds: [] })
    expect(f.entries.has(API_CACHE)).toBe(false)
  })

  it('a known A family is confirmed inside the cookie lock, while a newly prepared foreign ID survives resolution', async () => {
    const refresh = deferred<Response>()
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const request = input as Request
      if (request.url.endsWith('/auth/verify')) return json({ error: 'internal' }, 500)
      if (request.url.endsWith('/auth/refresh')) {
        expect(request.headers.get('x-tm-expected-user')).toBe(USER_A)
        expect(request.headers.get('x-tm-expected-session')).toBe(FAMILY_A)
        return refresh.promise
      }
      return json({ private: 'A' })
    })
    const f = await fixture(fetcher, true), login = await signIn(f.first, f.initial.epoch)
    await login.response
    const recovery = f.second.network(privateRequest())
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    const prepared = crypto.randomUUID()
    expect(await f.first.admit(prepared, f.initial.epoch)).toBe(true)
    refresh.resolve(json({ userId: USER_A, sessionId: FAMILY_A }))
    expect((await recovery).status).toBe(503) // The probe succeeded, but this newer sign-in admission still gates publication.
    expect(await f.second.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [prepared], credentialRevision: 1 })
    await f.first.cancelOwned(prepared)
    expect((await f.second.network(privateRequest())).status).toBe(200)
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it.each(['foreign-user', 'same-user-new-family', 'revoked'] as const)('a binding probe rejects%s without dispatching private B traffic', async (kind) => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const request = input as Request
      if (request.url.endsWith('/auth/verify')) return json({ error: 'internal' }, 500, 'issued')
      expect(request.url).toBe(`${ORIGIN}/api/auth/refresh`)
      expect(request.headers.get('x-tm-expected-user')).toBe(USER_A)
      expect(request.headers.get('x-tm-expected-session')).toBe(FAMILY_A)
      if (kind === 'revoked') return json({ error: 'unauthorized' }, 401)
      return json({ userId: kind === 'foreign-user' ? USER_B : USER_A, sessionId: FAMILY_B })
    })
    const f = await fixture(fetcher, true), login = await signIn(f.first, f.initial.epoch)
    await login.response
    await expectCacheA(f.storage)
    expect((await f.second.network(privateRequest())).status).toBe(401)
    expect(await f.first.current()).toMatchObject({ ended: true, authIds: [] })
    expect(f.entries.has(API_CACHE)).toBe(false)
    expect(f.revoked).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each(['network', 'HTML', 'partial'] as const)('an uncertain%s family probe keeps A and its barrier across restart without retry loops', async (kind) => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      if ((input as Request).url.endsWith('/auth/verify')) return json({ error: 'internal' }, 500)
      if (kind === 'network') throw new TypeError('offline')
      if (kind === 'HTML') return new Response('<html>offline</html>', { status: 401, headers: { 'Content-Type': 'text/html' } })
      return new Response('{"error":', { status: 401, headers: { 'Content-Type': 'application/json' } })
    })
    const f = await fixture(fetcher, true), login = await signIn(f.first, f.initial.epoch)
    await login.response
    expect((await f.second.network(privateRequest())).status).toBe(503)
    const restarted = new OfflineApi(f.storage, fetcher, f.revoked, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [login.id] })
    await expectCacheA(f.storage)
    expect(f.revoked).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
