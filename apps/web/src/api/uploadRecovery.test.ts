import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_NOT_EXECUTED_HEADER } from '@task-manager/shared/model'
import { attachmentApi } from './server'
import { sessionEnded, sessionEpoch, sessionRevision, startSession, synchronizeSession } from '../pwa/session'
import { nativeSessionOwner, packResponse, unpackRequest, type RequestEnvelope } from '../pwa/sessionTransport'
import { AUTH_EXCHANGE } from '../pwa/cookieExchange'
import { API_CACHE, SESSION_STATE } from '../pwa/shared'
import { OfflineApi } from '../pwa/offlineApi'
import { memoryCaches, originLocks } from '../pwa/authTestSupport'

const USER_A = '11111111-1111-4111-8111-111111111111'
const USER_B = '22222222-2222-4222-8222-222222222222'
const FAMILY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
class Xhr {
  static sent: Xhr[] = []
  responseType = ''
  responseText = ''
  status = 0
  upload = { onprogress: null as unknown }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  requestHeaders = new Headers()
  responseHeaders = new Headers()
  form!: FormData
  open() {}
  setRequestHeader(name: string, value: string) { this.requestHeaders.set(name, value) }
  getResponseHeader(name: string) { return this.responseHeaders.get(name) }
  getAllResponseHeaders() { return [...this.responseHeaders].map(([key, value]) => `${key}: ${value}`).join('\r\n') }
  send(form: FormData) { this.form = form; Xhr.sent.push(this) }
  abort() { this.onabort?.() }
  answer(status: number, body: string, type = 'application/json', proof = false) {
    this.status = status; this.responseText = body; this.responseHeaders = new Headers({ 'Content-Type': type })
    if (proof) this.responseHeaders.set(AUTH_NOT_EXECUTED_HEADER, '1')
    this.onload?.()
  }
}
beforeEach(async () => {
  const local = new Map<string, string>()
  vi.stubGlobal('localStorage', { get length() { return local.size }, key: (i: number) => [...local.keys()][i] ?? null, getItem: (key: string) => local.get(key) ?? null, setItem: (key: string, value: string) => { local.set(key, value) }, removeItem: (key: string) => { local.delete(key) } })
  vi.stubGlobal('navigator', { locks: originLocks() })
  vi.stubGlobal('location', { origin: 'https://tasks.test' })
  vi.stubGlobal('caches', memoryCaches().storage)
  vi.stubGlobal('fetch', vi.fn(async () => json({ userId: USER_A, sessionId: FAMILY_A })))
  vi.stubGlobal('XMLHttpRequest', Xhr)
  Xhr.sent = []
  await startSession()
  await synchronizeSession()
  await (await caches.open(API_CACHE)).put('https://tasks.test/api/auth/me', json({ me: { id: USER_A } }))
})
afterEach(() => vi.unstubAllGlobals())

function workerOwner(api: OfflineApi): ServiceWorker {
  return { postMessage: (message: { type: string; request?: RequestEnvelope }, ports: MessagePort[]) => {
    const port = ports[0]!
    if (message.type === SESSION_STATE) void api.current().then((state) => { port.postMessage(state); port.close() })
    else if (message.type === AUTH_EXCHANGE) {
      const request = unpackRequest(message.request!, 'https://tasks.test', new AbortController().signal)
      void api.auth(request).then(packResponse).then((response) => { port.postMessage({ response }); port.close() })
    }
  } } as ServiceWorker
}

describe('native XHR uses the canonical generation captured before its actual send', () => {
  it.each([false, true])('two delayed401 uploads from generation N trigger one exchange (worker restart between replies=%s)', async (restart) => {
    const epoch = sessionEpoch(), revision = sessionRevision()
    const first = attachmentApi.upload('t1', new File(['first'], 'one.txt'))
    const second = attachmentApi.upload('t2', new File(['second'], 'two.txt'))
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(2))
    let registration: { active: ServiceWorker } | undefined
    if (restart) {
      const api = new OfflineApi(caches, fetch, async () => {}, async () => {})
      await api.current()
      registration = { active: workerOwner(api) }
      vi.stubGlobal('navigator', { locks: navigator.locks, serviceWorker: { controller: null, getRegistration: async () => registration } })
    }
    Xhr.sent[0]!.answer(401, '{"error":"unauthorized"}', 'application/json', true)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(3))
    Xhr.sent[2]!.answer(201, '{"id":"first"}')
    await expect(first).resolves.toMatchObject({ id: 'first' })
    if (restart) {
      const api = new OfflineApi(caches, fetch, async () => {}, async () => {})
      await api.current()
      registration!.active = workerOwner(api)
    }
    Xhr.sent[1]!.answer(401, '{"error":"unauthorized"}', 'application/json', true)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(4))
    Xhr.sent[3]!.answer(201, '{"id":"second"}')
    await expect(second).resolves.toMatchObject({ id: 'second' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(sessionEpoch()).toBe(epoch)
    expect(sessionRevision()).toBe(revision)
    expect(sessionEnded()).toBe(false)
    expect((Xhr.sent[2]!.form.get('file') as File).name).toBe('one.txt')
    expect(await (Xhr.sent[3]!.form.get('file') as File).text()).toBe('second')
  })

  it.each(['html', 'partial', 'other-error', 'true-json'] as const)('a %s401 on the retried XHR only revokes a proven auth failure', async (kind) => {
    const epoch = sessionEpoch()
    const upload = attachmentApi.upload('t1', new File(['same bytes'], 'same.txt'))
    const observed = upload.catch((error: unknown) => error)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(1))
    Xhr.sent[0]!.answer(401, '{"error":"unauthorized"}', 'application/json', true)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(2))
    const body = kind === 'html' ? '<html>proxy</html>' : kind === 'partial' ? '{"error":' : kind === 'other-error' ? '{"error":"other"}' : '{"error":"unauthorized"}'
    Xhr.sent[1]!.answer(401, body, kind === 'html' ? 'text/html' : 'application/json')
    expect(await observed).toMatchObject({ status: kind === 'true-json' ? 401 : 503 })
    const restarted = new OfflineApi(caches, fetch, async () => {}, async () => {})
    if (kind === 'true-json') {
      await vi.waitFor(async () => expect((await restarted.current()).ended).toBe(true))
      expect(sessionEnded()).toBe(true)
    } else {
      expect(await restarted.current()).toMatchObject({ epoch, ended: false })
      expect(await (await caches.open(API_CACHE)).match('https://tasks.test/api/auth/me')).toBeDefined()
      expect(sessionEnded()).toBe(false)
    }
  })

  it('a late retried401 from A cannot end B or remove B offline body', async () => {
    const upload = attachmentApi.upload('t1', new File(['A'], 'A.txt'))
    const observed = upload.catch((error: unknown) => error)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(1))
    Xhr.sent[0]!.answer(401, '{"error":"unauthorized"}', 'application/json', true)
    await vi.waitFor(() => expect(Xhr.sent).toHaveLength(2))
    const owner = nativeSessionOwner()
    await owner.end(false, sessionEpoch())
    const next = await owner.start((await owner.current()).epoch, () => true, undefined, USER_B)
    await startSession(next!.epoch)
    await (await caches.open(API_CACHE)).put('https://tasks.test/api/auth/me', json({ me: { id: USER_B } }))
    Xhr.sent[1]!.answer(401, '{"error":"unauthorized"}')
    expect(await observed).toMatchObject({ status: 401 })
    expect(await owner.current()).toMatchObject({ epoch: next!.epoch, ended: false, userId: USER_B })
    expect(sessionEnded()).toBe(false)
    expect(await (await (await caches.open(API_CACHE)).match('https://tasks.test/api/auth/me'))!.json()).toEqual({ me: { id: USER_B } })
  })
})
