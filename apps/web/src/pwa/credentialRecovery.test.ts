import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_COOKIE_STATE_HEADER, AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'
import { AUTH_TIMEOUT_MS, OfflineApi, SESSION_CACHE } from './offlineApi'
import { API_CACHE, AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER, SESSION_STALE_HEADER } from './shared'
import { AUTH_RECOVERY_HEADER, REPLAYABLE_BODY_HEADER } from './cookieExchange'
import { memoryCaches, originLocks } from './authTestSupport'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const FAMILY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FAMILY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
const denied = (proof = false) => json({ error: 'unauthorized' }, 401, proof ? { [AUTH_NOT_EXECUTED_HEADER]: '1' } : {})
const req = (path = '/api/tasks/t1', method = 'GET', body?: string) => new Request(`https://tasks.test${path}`, { method, body, headers: body === undefined ? {} : { [REPLAYABLE_BODY_HEADER]: '1' } })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function fixture(fetcher: typeof fetch) {
  const memory = memoryCaches()
  await (await memory.storage.open(API_CACHE)).put('https://tasks.test/api/auth/me', json({ me: { id: USER_A } }))
  await (await memory.storage.open(API_CACHE)).put('https://tasks.test/api/workspace', json({ me: { id: USER_A }, tasks: ['private A'] }))
  const revoked = vi.fn(async () => {})
  const api = new OfflineApi(memory.storage, fetcher, revoked, async () => {})
  const initial = await api.current()
  return { ...memory, api, initial, revoked }
}

beforeEach(() => vi.stubGlobal('navigator', { locks: originLocks() }))
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('web credential recovery within an accepted offline epoch', () => {
  it('password recovery request/inspect stay public after logout and do not rotate or revive its identity', async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => (input as Request).url.endsWith('/request') ? json({}, 202) : json({ factorRequired: true }))
    const f = await fixture(fetcher)
    await f.api.end(false, f.initial.epoch)
    const ended = await f.api.current()
    expect((await f.api.network(req('/api/auth/password-recovery/request', 'POST', '{"email":"unit@example.test"}'))).status).toBe(202)
    expect((await f.api.network(req('/api/auth/password-recovery/inspect', 'POST', '{"token":"synthetic"}'))).status).toBe(200)
    expect(await f.api.current()).toEqual(ended)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it.each([400, 410, 503])('an unsuccessful recovery confirmation%s leaves accepted offline identity intact', async (status) => {
    const f = await fixture(async () => json({ error: 'validation' }, status, { [AUTH_COOKIE_STATE_HEADER]: 'unchanged' }))
    const id = crypto.randomUUID()
    expect(await f.api.admit(id, f.initial.epoch)).toBe(true)
    expect((await f.api.auth(new Request('https://tasks.test/api/auth/password-recovery/confirm', {
      method: 'POST', headers: { [SESSION_EPOCH_HEADER]: f.initial.epoch, [AUTH_PAUSE_HEADER]: id }, body: '{"token":"synthetic"}',
    }))).status).toBe(status)
    expect(await f.api.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, authIds: [] })
    expect(f.entries.has(API_CACHE)).toBe(true)
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('serializes recovery confirmation Set-Cookie/body and refuses a second obsolete confirmation before dispatch', async () => {
    const body = deferred<Blob>()
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      expect((input as Request).url).toBe('https://tasks.test/api/auth/password-recovery/confirm')
      const response = json({ me: { id: USER_B } })
      vi.spyOn(response, 'blob').mockReturnValue(body.promise)
      return response
    })
    const f = await fixture(fetcher)
    const one = crypto.randomUUID(), two = crypto.randomUUID()
    await f.api.admit(one, f.initial.epoch)
    await f.api.admit(two, f.initial.epoch)
    const confirmation = (id: string) => f.api.auth(new Request('https://tasks.test/api/auth/password-recovery/confirm', {
      method: 'POST', headers: { [SESSION_EPOCH_HEADER]: f.initial.epoch, [AUTH_PAUSE_HEADER]: id }, body: '{"token":"synthetic"}',
    }))
    const first = confirmation(one), second = confirmation(two)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    body.resolve(new Blob([JSON.stringify({ me: { id: USER_B } })]))
    expect((await first).status).toBe(200)
    expect((await second).headers.get(SESSION_STALE_HEADER)).toBe('1')
    expect(fetcher).toHaveBeenCalledOnce()
    expect(await f.api.current()).toMatchObject({ ended: false, userId: USER_B, authIds: [] })
    expect((await f.api.current()).epoch).not.toBe(f.initial.epoch)
    expect(f.entries.has(API_CACHE)).toBe(false)
  })

  it('one refresh repairs concurrent page and background requests without clearing cache or changing epoch', async () => {
    const refreshBody = deferred<Response>()
    let fresh = false
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const request = input as Request
      if (request.url.endsWith('/auth/refresh')) {
        expect(request.headers.get('x-tm-expected-user')).toBe(USER_A)
        const response = await refreshBody.promise
        fresh = true
        return response
      }
      return fresh ? json({ ok: true }) : denied(true)
    })
    const f = await fixture(fetcher)
    const requests = [f.api.network(req()), f.api.network(req('/api/diagnostics', 'POST', '{}'))]
    await vi.waitFor(() => expect(fetcher.mock.calls.filter(([r]) => (r as Request).url.endsWith('/auth/refresh'))).toHaveLength(1))
    refreshBody.resolve(json({ userId: USER_A, sessionId: FAMILY_A }))
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200])
    const state = await f.api.current()
    expect(state).toMatchObject({ epoch: f.initial.epoch, ended: false, userId: USER_A, sessionId: FAMILY_A, credentialRevision: 1 })
    expect(f.entries.has(API_CACHE)).toBe(true)
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('independent owners waiting for the origin lock reuse the persisted credential revision', async () => {
    let fresh = false, exchanges = 0
    const fetcher: typeof fetch = async (input) => {
      if ((input as Request).url.endsWith('/auth/refresh')) { exchanges++; fresh = true; return json({ userId: USER_A, sessionId: FAMILY_A }) }
      return fresh ? json({ ok: true }) : denied()
    }
    const f = await fixture(fetcher)
    const worker = new OfflineApi(f.storage, fetcher, async () => {}, async () => {})
    await worker.current()
    const result = await Promise.all([f.api.network(req()), worker.network(req())])
    expect(result.map((r) => r.status)).toEqual([200, 200])
    expect(exchanges).toBe(1)
    expect((await worker.current()).epoch).toBe(f.initial.epoch)
  })

  it.each(['network', '502', 'html', 'partial'] as const)('preserves accepted offline identity after a %s refresh, including worker restart', async (failure) => {
    const fetcher: typeof fetch = async (input) => {
      if (!(input as Request).url.endsWith('/auth/refresh')) return denied()
      if (failure === 'network') throw new TypeError('offline')
      if (failure === '502') return new Response('Bad Gateway', { status: 502 })
      if (failure === 'html') return new Response('<html>proxy</html>', { headers: { 'Content-Type': 'text/html' } })
      return json({ userId: USER_A })
    }
    const f = await fixture(fetcher)
    const response = await f.api.network(req())
    expect(response.status).toBe(503)
    expect(response.headers.get(AUTH_RECOVERY_HEADER)).toBe('unavailable')
    const restarted = new OfflineApi(f.storage, fetcher, async () => {}, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch: f.initial.epoch, ended: false })
    expect(f.entries.has(API_CACHE)).toBe(true)
    expect(f.revoked).not.toHaveBeenCalled()
  })

  it('does not enter the network or remove snapshots when the browser cannot coordinate cookie exchanges', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => denied())
    const f = await fixture(fetcher)
    vi.stubGlobal('navigator', {})
    const response = await f.api.refresh(f.initial.epoch)
    expect(response.status).toBe(503)
    expect(fetcher).not.toHaveBeenCalled()
    expect((await f.api.current()).ended).toBe(false)
    expect(f.entries.has(API_CACHE)).toBe(true)
  })

  it('revokes the accepted family only on an actual failed refresh or on the one retried401', async () => {
    for (const refreshDenied of [true, false]) {
      let calls = 0
      const f = await fixture(async (input) => {
        calls++
        return (input as Request).url.endsWith('/auth/refresh') && !refreshDenied ? json({ userId: USER_A, sessionId: FAMILY_A }) : denied()
      })
      expect((await f.api.network(req())).status).toBe(401)
      expect(calls).toBe(refreshDenied ? 2 : 3)
      expect((await f.api.current()).ended).toBe(true)
      expect(f.entries.has(API_CACHE)).toBe(false)
      expect(f.revoked).toHaveBeenCalledOnce()
    }
  })

  it.each(['html', 'partial', 'other-error'] as const)('a %s401 after a successful refresh preserves the accepted epoch and cache across restart', async (kind) => {
    let fresh = false
    const fetcher: typeof fetch = async (input) => {
      if ((input as Request).url.endsWith('/auth/refresh')) { fresh = true; return json({ userId: USER_A, sessionId: FAMILY_A }) }
      if (!fresh) return denied()
      if (kind === 'html') return new Response('<html>proxy login</html>', { status: 401, headers: { 'Content-Type': 'text/html' } })
      if (kind === 'partial') return new Response('{"error":', { status: 401, headers: { 'Content-Type': 'application/json' } })
      return json({ error: 'other' }, 401)
    }
    const f = await fixture(fetcher)
    expect((await f.api.network(req())).status).toBe(503)
    expect(await f.api.current()).toMatchObject({ epoch: f.initial.epoch, ended: false, credentialRevision: 1 })
    expect(f.revoked).not.toHaveBeenCalled()
    expect(f.entries.has(API_CACHE)).toBe(true)
    expect(await new OfflineApi(f.storage, fetcher, async () => {}, async () => {}).current()).toMatchObject({ epoch: f.initial.epoch, ended: false })
  })

  it.each([false, true])('repeats a mutation only with an explicit pre-execution proof (%s)', async (proof) => {
    const bodies: string[] = []
    let fresh = false
    const f = await fixture(async (input) => {
      const request = input as Request
      if (request.url.endsWith('/auth/refresh')) { fresh = true; return json({ userId: USER_A, sessionId: FAMILY_A }) }
      bodies.push(await request.text())
      return fresh ? json({ id: 'one committed mutation' }, 201) : denied(proof)
    })
    const response = await f.api.network(req('/api/tasks', 'POST', '{"title":"one"}'))
    expect(response.status).toBe(proof ? 201 : 401)
    expect(bodies).toEqual(proof ? ['{"title":"one"}', '{"title":"one"}'] : ['{"title":"one"}'])
    expect(response.headers.get(AUTH_RECOVERY_HEADER)).toBe(proof ? 'handled' : 'not-repeated')
    expect((await f.api.current()).ended).toBe(false)
  })

  it('sends a marked chat comment without accessing its body stream before dispatch', async () => {
    const comment = { body: 'Проверка отправки' }
    const request = req('/api/chats/task/messages', 'POST', JSON.stringify(comment))
    const bodyGetter = vi.spyOn(request, 'body', 'get')
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      expect(bodyGetter).not.toHaveBeenCalled()
      expect(await (input as Request).json()).toEqual(comment)
      return json({ id: 'message' }, 201)
    })
    const f = await fixture(fetcher)

    expect((await f.api.network(request)).status).toBe(201)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('never replays a successful mutation, network error,502 or an already aborted request', async () => {
    for (const status of [201, 502, 'network'] as const) {
      const fetcher = vi.fn<typeof fetch>(async () => { if (status === 'network') throw new TypeError('offline'); return json({}, status) })
      const f = await fixture(fetcher)
      await f.api.network(req('/api/tasks', 'POST', '{}')).catch(() => undefined)
      expect(fetcher).toHaveBeenCalledOnce()
      expect((await f.api.current()).ended).toBe(false)
    }
    const fetcher = vi.fn<typeof fetch>()
    const f = await fixture(fetcher)
    const controller = new AbortController()
    controller.abort()
    await expect(f.api.network(new Request(req(), { signal: controller.signal }))).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('does not clone or repeat an arbitrary streaming mutation even if its401 carried the server proof', async () => {
    let requests = 0
    const f = await fixture(async (input) => {
      if ((input as Request).url.endsWith('/auth/refresh')) return json({ userId: USER_A, sessionId: FAMILY_A })
      requests++
      return denied(true)
    })
    const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
    const request = new Request('https://tasks.test/api/tasks', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    const response = await f.api.network(request)
    expect(response.headers.get(AUTH_RECOVERY_HEADER)).toBe('not-repeated')
    expect(requests).toBe(1)
    expect(request.bodyUsed).toBe(false)
    expect((await f.api.current()).ended).toBe(false)
  })

  it('replays a task multipart selection with exactly the same filename, bytes and upload id', async () => {
    const selections: { name: string; content: string; id: string | null }[] = []
    const f = await fixture(async (input) => {
      const request = input as Request
      if (request.url.endsWith('/auth/refresh')) return json({ userId: USER_A, sessionId: FAMILY_A })
      const form = await request.formData(), file = form.get('file') as File
      selections.push({ name: file.name, content: await file.text(), id: request.headers.get('X-Upload-Id') })
      return selections.length === 1 ? denied() : json({ id: 'same selection' }, 201)
    })
    const body = new FormData()
    body.append('file', new File(['same bytes'], 'evidence.txt'), 'evidence.txt')
    const response = await f.api.network(new Request('https://tasks.test/api/tasks/t1/attachments', {
      method: 'POST', body, headers: { [REPLAYABLE_BODY_HEADER]: '1', 'X-Upload-Id': FAMILY_A },
    }))
    expect(response.status).toBe(201)
    expect(selections).toEqual(Array.from({ length: 2 }, () => ({ name: 'evidence.txt', content: 'same bytes', id: FAMILY_A })))
  })

  it('binds later refreshes to the stable family and refuses a different identity without accepting its data', async () => {
    let exchanges = 0
    const f = await fixture(async (input) => {
      const request = input as Request
      if (!request.url.endsWith('/auth/refresh')) return denied()
      exchanges++
      if (exchanges === 1) return json({ userId: USER_A, sessionId: FAMILY_A })
      expect(request.headers.get('x-tm-expected-user')).toBe(USER_A)
      expect(request.headers.get('x-tm-expected-session')).toBe(FAMILY_A)
      return json({ userId: USER_B, sessionId: FAMILY_B })
    })
    expect((await f.api.refresh(f.initial.epoch)).status).toBe(200)
    expect((await f.api.refresh(f.initial.epoch)).status).toBe(401)
    expect((await f.api.current()).ended).toBe(true)
  })

  it('holds the cookie mutex beyond a timeout until an abort-ignoring old fetch settles, then admits B', async () => {
    vi.useFakeTimers()
    const old = deferred<Response>()
    let cookie = 'A', calls = 0
    const f = await fixture(async () => {
      calls++
      if (calls === 1) { const response = await old.promise; cookie = 'late A'; return response }
      cookie = 'B'
      return json({ me: { id: USER_B } })
    })
    const refresh = f.api.refresh(f.initial.epoch)
    await vi.waitFor(() => expect(calls).toBe(1))
    await f.api.end(false, f.initial.epoch)
    const ended = await f.api.current()
    const id = crypto.randomUUID()
    expect(await f.api.admit(id, ended.epoch)).toBe(true)
    const login = f.api.auth(new Request('https://tasks.test/api/auth/verify', { method: 'POST', headers: { [SESSION_EPOCH_HEADER]: ended.epoch, [AUTH_PAUSE_HEADER]: id } }))
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS + 1)
    expect(calls).toBe(1)
    old.resolve(json({ userId: USER_A, sessionId: FAMILY_A }))
    expect((await refresh).status).toBe(503)
    expect((await login).status).toBe(200)
    expect(cookie).toBe('B')
    expect(await f.api.current()).toMatchObject({ ended: false, userId: USER_B })
  })

  it('does not mark an interrupted refresh as an unconfirmed identity change in the durable journal', async () => {
    const pending = deferred<Response>()
    const f = await fixture(async () => pending.promise)
    const refresh = f.api.refresh(f.initial.epoch)
    await Promise.resolve()
    const saved = await (await f.storage.open(SESSION_CACHE)).match('/api/.session-state')
    expect(await saved!.json()).toMatchObject({ epoch: f.initial.epoch, authStarted: [] })
    pending.reject(new TypeError('worker interrupted'))
    await refresh
    expect(await new OfflineApi(f.storage, async () => denied(), async () => {}, async () => {}).current()).toMatchObject({ epoch: f.initial.epoch, ended: false })
  })
})
