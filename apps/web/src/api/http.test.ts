import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiRequestError, ForeignAnswerError, parseApiAnswer, request, ServerUnavailableError, setUnauthorizedHandler, UnconfirmedSessionError } from './http'
import { attachmentApi, chatFileApi, serverApi } from './server'
import { mockApi } from './mock'
import { acceptWorkspaceResponse, clearWorkspaceFreshness, workspaceFreshness, workspaceStale } from '../pwa/freshness'
import { endSession, sessionEnded, sessionEpoch, startSession } from '../pwa/session'
import { beginAuthPause, finishAuthPause } from '../pwa/authPause'
import { CACHED_AT_HEADER, SESSION_STATE, SESSION_STALE_HEADER } from '../pwa/shared'
import { contentReady, invalidateContent, taskWasRemoved } from '../personalData'
import { memoryCaches, originLocks } from '../pwa/authTestSupport'
import { nativeSessionOwner } from '../pwa/sessionTransport'
import { AUTH_COOKIE_STATE_HEADER } from '@task-manager/shared/model'
import { API_CACHE } from '../pwa/shared'
import { OfflineApi } from '../pwa/offlineApi'

// What Tuna answers every request of a browser without its cookie, shortened (roadmap, «Долг» 14).
const TUNA_PAGE = '<html><head><title>Требуется подтверждение</title></head><body><button id="confirm">Посетить</button></body></html>'
const HTML = 'text/html; charset=utf-8'
const JSON_TYPE = 'application/json; charset=utf-8'

/** Every fetch gets this answer; a fresh Response each time, as a body is read only once. */
function answer(status: number, body: string | null, contentType?: string): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status, headers: contentType ? { 'Content-Type': contentType } : undefined })))
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a failure')
    },
    (error: unknown) => error,
  )
}

function thrown(work: () => unknown): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error('expected a throw')
}

beforeEach(() => {
  const items = new Map<string, string>()
  vi.stubGlobal('localStorage', { get length() { return items.size }, key: (i: number) => [...items.keys()][i] ?? null, removeItem: (key: string) => { items.delete(key) }, getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value) } })
  vi.stubGlobal('navigator', { locks: originLocks() })
  vi.stubGlobal('caches', memoryCaches().storage)
  vi.stubGlobal('location', { origin: 'https://tasks.test' })
  answer(401, '{"error":"unauthorized"}', JSON_TYPE)
  return startSession()
})
afterEach(() => {
  vi.unstubAllGlobals()
  setUnauthorizedHandler(null)
  clearWorkspaceFreshness()
})

describe('request', () => {
  it.each(['issued500', 'HTML200'] as const)('the page keeps A and its cache after uncertain auth%s, while the durable owner blocks subsequent private traffic', async (kind) => {
    const epoch = sessionEpoch()
    const cache = await caches.open(API_CACHE)
    await cache.put('https://tasks.test/api/workspace', new Response('{"me":{"id":"A"},"private":"A"}', { headers: { 'Content-Type': JSON_TYPE } }))
    const fetcher = vi.fn(async () => kind === 'issued500'
      ? new Response('{"error":"internal"}', { status: 500, headers: { 'Content-Type': JSON_TYPE, [AUTH_COOKIE_STATE_HEADER]: 'issued' } })
      : new Response('<html>proxy</html>', { headers: { 'Content-Type': HTML } }))
    vi.stubGlobal('fetch', fetcher)
    const unauthorized = vi.fn()
    setUnauthorizedHandler(unauthorized)
    expect(await failure(request('POST', '/auth/verify', {}))).toBeInstanceOf(ApiRequestError)
    expect(sessionEpoch()).toBe(epoch)
    expect(sessionEnded()).toBe(false)
    expect((await nativeSessionOwner().current()).authIds).toHaveLength(1)
    expect(await failure(request('GET', '/workspace'))).toMatchObject({ status: 503 })
    const restarted = new OfflineApi(caches, fetcher, async () => {}, async () => {})
    expect(await restarted.current()).toMatchObject({ epoch, ended: false })
    expect((await restarted.current()).authIds).toHaveLength(1)
    expect(await (await cache.match('https://tasks.test/api/workspace'))!.json()).toEqual({ me: { id: 'A' }, private: 'A' })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(unauthorized).not.toHaveBeenCalled()
  })

  it('content invalidation rejects a late private read without revoking the same session or an unrelated POST', async () => {
    const before = sessionEpoch()
    let readStarted!: () => void, writeStarted!: () => void, release!: () => void
    const enteredRead = new Promise<void>((resolve) => { readStarted = resolve }), enteredWrite = new Promise<void>((resolve) => { writeStarted = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async (input: Request) => {
      if (input.method === 'GET') readStarted(); else writeStarted()
      await gate
      return new Response('{"ok":true}', { headers: { 'Content-Type': JSON_TYPE } })
    }))
    const read = request('GET', '/tasks/removed'), write = request('POST', '/users/unrelated/invite')
    void read.catch(() => {})
    await Promise.all([enteredRead, enteredWrite])
    invalidateContent(['removed'], true)
    await contentReady()
    release()
    await expect(read).rejects.toMatchObject({ status: 409, body: { error: 'conflict' } })
    await expect(write).resolves.toEqual({ ok: true })
    expect(sessionEpoch()).toBe(before)
    expect(sessionEnded()).toBe(false)
    expect(taskWasRemoved('removed')).toBe(true)
    invalidateContent(['ordinary-visibility-loss'])
    expect(taskWasRemoved('ordinary-visibility-loss')).toBe(false)
    await startSession()
    expect(taskWasRemoved('removed')).toBe(false)
  })

  it('keeps network and cached response metadata when loadWorkspace upgrades an old snapshot', async () => {
    const old = await mockApi.loadWorkspace()
    delete (old as unknown as Record<string, unknown>).divisions
    for (const person of [old.me, ...old.users]) delete (person as unknown as Record<string, unknown>).divisionScope
    const body = JSON.stringify(old)
    const cachedAt = '2026-11-05T09:00:00Z'
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': JSON_TYPE } }))
      .mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': JSON_TYPE, [CACHED_AT_HEADER]: cachedAt } })))
    workspaceStale()
    const fresh = await serverApi.loadWorkspace()
    expect(fresh.me.divisionScope).toBe('unspecified')
    expect(fresh.divisions).toEqual([])
    acceptWorkspaceResponse(fresh)
    expect(workspaceFreshness().stale).toBe(false)
    expect(workspaceFreshness().snapshotAt).toBeInstanceOf(Date)
    acceptWorkspaceResponse(await serverApi.loadWorkspace())
    expect(workspaceFreshness()).toEqual({ stale: true, snapshotAt: new Date(cachedAt) })
  })

  it('takes a 200 page that is not JSON for a check page answering instead of the server, not for empty data', async () => {
    answer(200, TUNA_PAGE, HTML)
    const error = await failure(request('GET', '/auth/me'))
    expect(error).toBeInstanceOf(ForeignAnswerError)
    expect(error).toBeInstanceOf(ApiRequestError)
    expect((error as ForeignAnswerError).status).toBe(200)
  })

  it('hands back the JSON of a 200, null for an empty 200 and undefined for 204', async () => {
    answer(200, '{"me":{"id":"u1"}}', JSON_TYPE)
    await expect(request('GET', '/auth/me')).resolves.toEqual({ me: { id: 'u1' } })
    answer(200, '')
    await expect(request('POST', '/tasks/t1/seen')).resolves.toBeNull()
    answer(204, null)
    await expect(request('POST', '/auth/logout')).resolves.toBeUndefined()
  })

  it('takes a 502 page of a proxy for a server that is down', async () => {
    answer(502, '<html>502 Bad Gateway</html>', HTML)
    expect(await failure(request('GET', '/workspace'))).toBeInstanceOf(ServerUnavailableError)
  })

  it('ends the session on a 401 outside the sign-in and invite flow only', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': JSON_TYPE, [AUTH_COOKIE_STATE_HEADER]: 'unchanged' } })))
    // Incorrect credentials on public endpoints must not revoke an already signed-in person's data.
    await failure(request('POST', '/auth/login', {}))
    await failure(request('POST', '/auth/verify', {}))
    await failure(request('POST', '/invites/abc/accept', {}))
    await failure(request('GET', '/auth/password/abc'))
    await failure(request('POST', '/auth/password/abc', {}))
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(sessionEnded()).toBe(false)
    const error = await failure(request('GET', '/workspace'))
    expect(error).toBeInstanceOf(ApiRequestError)
    expect((error as ApiRequestError).code).toBe('unauthorized')
    expect(onUnauthorized).toHaveBeenCalledTimes(1)

    const next = await nativeSessionOwner().start((await nativeSessionOwner().current()).epoch)
    await startSession(next!.epoch)
    await failure(request('GET', '/auth/me'))
    expect(onUnauthorized).toHaveBeenCalledTimes(2)
  })

  it('rejects a late successful snapshot after revocation and does not revoke a newly signed-in session', async () => {
    let complete!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { complete = resolve })))
    const pending = request('GET', '/workspace')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    endSession()
    await vi.waitFor(async () => expect((await nativeSessionOwner().current()).ended).toBe(true))
    const next = await nativeSessionOwner().start((await nativeSessionOwner().current()).epoch)
    await startSession(next!.epoch)
    complete(new Response('{"tasks":["old private task"]}', { headers: { 'Content-Type': JSON_TYPE } }))
    expect(await failure(pending)).toMatchObject({ status: 401 })
    expect(sessionEnded()).toBe(false)
  })

  it('does not end the session on a check page', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    answer(200, TUNA_PAGE, HTML)
    await failure(request('GET', '/workspace'))
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('does not revoke a new sign-in for a synthetic worker401 belonging to an older request', async () => {
    const onUnauthorized = vi.fn()
    setUnauthorizedHandler(onUnauthorized)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { [SESSION_STALE_HEADER]: '1' } })))
    expect(await failure(request('GET', '/workspace'))).toMatchObject({ status: 401 })
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(sessionEnded()).toBe(false)
  })

  it('does not send an old auth action after its handshake discovers a newer confirmed epoch', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage: (message: { type: string }, ports: MessagePort[]) => {
      expect(message.type).toBe(SESSION_STATE)
      ports[0]!.postMessage({ epoch: 'newer-confirmed-login', ended: false, expired: false, protocol: 2, authIds: [] })
      ports[0]!.close()
    } } } })
    expect(await failure(request('POST', '/auth/verify', {}))).toMatchObject({ status: 401 })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('fails closed before private fetches when an old controller lacks the versioned handshake', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage: (_message: object, ports: MessagePort[]) => {
      ports[0]!.postMessage({ epoch: 'legacy', ended: false, expired: false })
      ports[0]!.close()
    } } } })
    expect(await failure(request('GET', '/workspace'))).toMatchObject({ message: expect.stringContaining('Обновите приложение') })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('refuses a new auth before fetch when shared pause storage cannot be written, preserving active A', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError') })
    expect(await failure(request('POST', '/auth/verify', {}))).toBeInstanceOf(TypeError)
    expect(fetcher).not.toHaveBeenCalled()
    expect(sessionEnded()).toBe(false)
  })

  it.each([false, true])('bootstraps an auth dispatched before the first controller appeared (page already ended=%s)', async (ended) => {
    const workers: { controller: { postMessage: ReturnType<typeof vi.fn> } | null } = { controller: null }
    vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: workers })
    if (ended) {
      answer(401, '{"error":"unauthorized"}', JSON_TYPE)
      await failure(request('GET', '/auth/me'))
      expect(sessionEnded()).toBe(true)
    }
    let respond!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { respond = resolve })))
    const pending = request('POST', '/auth/verify', {})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const postMessage = vi.fn((message: { type: string }, ports: MessagePort[]) => {
      expect(message.type).toBe(SESSION_STATE)
      void nativeSessionOwner().current().then((state) => { ports[0]!.postMessage(state); ports[0]!.close() })
    })
    workers.controller = { postMessage }
    respond(new Response('{"me":{"id":"first-user"}}', { headers: { 'Content-Type': JSON_TYPE } }))
    await expect(pending).resolves.toEqual({ me: { id: 'first-user' } })
    expect(postMessage).toHaveBeenCalled()
    expect(sessionEnded()).toBe(false)
  })

  it('distinguishes a queued obsolete-epoch logout refusal from an actual server401', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { [SESSION_STALE_HEADER]: '1' } })))
    expect(await failure(request('POST', '/auth/logout-all'))).toBeInstanceOf(UnconfirmedSessionError)
    answer(401, '{"error":"unauthorized"}', JSON_TYPE)
    expect(await failure(request('POST', '/auth/logout-all'))).not.toBeInstanceOf(UnconfirmedSessionError)
  })
})

describe('parseApiAnswer, the rule of requests and uploads', () => {
  it('passes our JSON and empty answers', () => {
    expect(parseApiAnswer(201, JSON_TYPE, '{"id":"a1"}')).toEqual({ id: 'a1' })
    expect(parseApiAnswer(200, null, '')).toBeNull()
    expect(parseApiAnswer(204, null, '')).toBeUndefined()
  })

  it('refuses any other 2xx body: a page, JSON under another type or none, broken JSON', () => {
    for (const [type, body] of [[HTML, TUNA_PAGE], ['text/plain', '{"id":"a1"}'], [null, '{"id":"a1"}'], [JSON_TYPE, '<html>']] as const) {
      expect(thrown(() => parseApiAnswer(200, type, body))).toBeInstanceOf(ForeignAnswerError)
    }
  })

  it('reads errors as before: our body, 502–504 without it, else the status', () => {
    expect(thrown(() => parseApiAnswer(409, JSON_TYPE, '{"error":"conflict","message":"Данные изменились"}'))).toMatchObject({
      status: 409,
      body: { error: 'conflict', message: 'Данные изменились' },
    })
    expect(thrown(() => parseApiAnswer(504, HTML, '<html>Gateway Timeout</html>'))).toBeInstanceOf(ServerUnavailableError)
    const notFound = thrown(() => parseApiAnswer(404, HTML, '<html>Туннель не найден</html>'))
    expect(notFound).not.toBeInstanceOf(ForeignAnswerError)
    expect((notFound as ApiRequestError).code).toBe('not_found')
  })
})

describe('uploads', () => {
  it('rejects a paused auth before constructing or sending XHR even without a controller, preserving A and its cache', async () => {
    vi.stubGlobal('navigator', {})
    const epoch = sessionEpoch()
    const pauseId = beginAuthPause(epoch)
    const send = vi.fn()
    const construct = vi.fn(function () { return { send } })
    const clearCache = vi.fn()
    vi.stubGlobal('XMLHttpRequest', construct)
    vi.stubGlobal('caches', { delete: clearCache })
    try {
      expect(await failure(attachmentApi.upload('t1', new File(['private content'], 'private.txt')))).toMatchObject({ status: 503 })
      expect(construct).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
      expect(clearCache).not.toHaveBeenCalled()
      expect(sessionEpoch()).toBe(epoch)
      expect(sessionEnded()).toBe(false)
    } finally { finishAuthPause(pauseId) }
  })
  const uploadHeaders = new Map<string, string>()
  /** The XMLHttpRequest of uploadFile, answering at once with this status, type and body. */
  function xhrAnswering(status: number, body: string, contentType: string | null): void {
    uploadHeaders.clear()
    class FakeXhr {
      status = 0
      responseText = ''
      responseType = ''
      upload: { onprogress: unknown } = { onprogress: null }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open() {}
      setRequestHeader(name: string, value: string) { uploadHeaders.set(name.toLowerCase(), value) }
      abort() {}
      getResponseHeader(name: string) {
        return name.toLowerCase() === 'content-type' ? contentType : null
      }
      send() {
        this.status = status
        this.responseText = body
        queueMicrotask(() => this.onload?.())
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
  }

  const file = () => new File(['фото'], 'photo.jpg', { type: 'image/jpeg' })

  it('rejects a check page instead of handing it back as the attachment', async () => {
    xhrAnswering(200, TUNA_PAGE, HTML)
    expect(await failure(attachmentApi.upload('t1', file()))).toBeInstanceOf(ForeignAnswerError)
  })

  it('hands back the attachment the server sent', async () => {
    xhrAnswering(201, '{"id":"a1","name":"photo.jpg"}', JSON_TYPE)
    await expect(attachmentApi.upload('t1', file())).resolves.toEqual({ id: 'a1', name: 'photo.jpg' })
  })

  it('revokes a protected401 upload even without a controlling service worker', async () => {
    const expired = vi.fn()
    setUnauthorizedHandler(expired)
    xhrAnswering(401, '{"error":"unauthorized"}', JSON_TYPE)
    expect(await failure(attachmentApi.upload('t1', file()))).toMatchObject({ status: 401 })
    expect(expired).toHaveBeenCalledWith(true)
    expect(sessionEnded()).toBe(true)
  })

  it('rejects an upload response arriving after local logout', async () => {
    xhrAnswering(201, '{"id":"a1","name":"photo.jpg"}', JSON_TYPE)
    const pending = attachmentApi.upload('t1', file())
    endSession(false)
    expect(await failure(pending)).toMatchObject({ status: 401 })
  })

  it('sends the preserved selection id for task attachments only, without changing the401 guard', async () => {
    const uploadId = '160210f9-36f9-4bbe-aa73-e4be5b4ab500'
    xhrAnswering(201, '{"id":"a1","name":"photo.jpg"}', JSON_TYPE)
    await attachmentApi.upload('t1', file(), { uploadId })
    expect(uploadHeaders.get('x-upload-id')).toBe(uploadId)
    xhrAnswering(201, '{"id":"a1","name":"photo.jpg"}', JSON_TYPE)
    await attachmentApi.upload('t1', file(), { uploadId })
    expect(uploadHeaders.get('x-upload-id')).toBe(uploadId)
    xhrAnswering(201, '{"id":"chat1","name":"photo.jpg"}', JSON_TYPE)
    await chatFileApi.upload('general', file(), { uploadId })
    expect(uploadHeaders.has('x-upload-id')).toBe(false)
    xhrAnswering(401, '{"error":"unauthorized"}', JSON_TYPE)
    expect(await failure(attachmentApi.upload('t1', file(), { uploadId }))).toMatchObject({ status: 401 })
    expect(sessionEnded()).toBe(true)
  })

  it('says the file is too big when a proxy refuses the body without our JSON, and keeps our own 413 text', async () => {
    xhrAnswering(413, '<html>413 Request Entity Too Large</html>', HTML)
    expect(await failure(attachmentApi.upload('t1', file()))).toMatchObject({ status: 413, body: { error: 'validation', message: 'Файл больше 25 МБ' } })
    xhrAnswering(413, '{"error":"validation","message":"Не больше 25 МБ на файл"}', JSON_TYPE)
    expect(await failure(attachmentApi.upload('t1', file()))).toMatchObject({ status: 413, body: { message: 'Не больше 25 МБ на файл' } })
  })
})
