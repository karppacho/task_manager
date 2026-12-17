import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const fixture = vi.hoisted(() => ({ epoch: 'A', content: 0, fetch: vi.fn(), capability: vi.fn(), ended: vi.fn() }))
vi.mock('../pwa/session', () => ({
  sessionRevision: () => fixture.epoch, sessionEpoch: () => fixture.epoch, sessionEnded: () => false,
  isCurrentSession: (revision: string) => revision === fixture.epoch, onSessionEnded: () => () => {},
  synchronizeSession: async () => {}, endSession: fixture.ended,
  cancelAuthPause: vi.fn(), completeAuthPause: vi.fn(), prepareAuthPause: vi.fn(), startSession: vi.fn(), supportsOwnPasswordEffect: vi.fn(),
}))
vi.mock('../personalData', () => ({ contentGeneration: () => fixture.content, contentReady: async () => {} }))
vi.mock('../pwa/authPause', () => ({ authPaused: () => false }))
vi.mock('../pwa/sessionTransport', () => ({ sessionFetch: fixture.fetch, supportsBackgroundDiagnostics: fixture.capability }))
vi.mock('../pwa/connectivityDiagnostics', () => ({ connectivityRunId: () => 'test-page-run', recordConnectivity: vi.fn() }))
const answer = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }
beforeEach(() => {
  vi.resetModules(); fixture.epoch = 'A'; fixture.content = 0
  fixture.fetch.mockReset(); fixture.capability.mockReset().mockResolvedValue(true); fixture.ended.mockReset()
  vi.stubGlobal('document', { visibilityState: 'visible' })
})
afterEach(() => vi.unstubAllGlobals())
describe('network protection through the public API', () => {
  it('joins concurrent GET readers without consuming a response body twice', async () => {
    const pending = deferred<Response>(); fixture.fetch.mockReturnValue(pending.promise)
    const { request } = await import('./http')
    const a = request('GET', '/workspace'), b = request('GET', '/workspace')
    pending.resolve(answer({ tasks: ['one'] }))
    await expect(a).resolves.toEqual({ tasks: ['one'] }); await expect(b).resolves.toEqual({ tasks: ['one'] })
    expect(fixture.fetch).toHaveBeenCalledOnce()
  })
  it('never coalesces or automatically repeats writes', async () => {
    fixture.fetch.mockImplementation(async () => answer({ id: crypto.randomUUID() }))
    const { request } = await import('./http')
    const [a, b] = await Promise.all([request('POST', '/tasks', { title: 'a' }), request('POST', '/tasks', { title: 'a' })])
    expect(a).not.toEqual(b); expect(fixture.fetch).toHaveBeenCalledTimes(2)
  })
  it('discards the old content and runs exactly one latest read after invalidation', async () => {
    const first = deferred<Response>(), entered = deferred<void>()
    fixture.fetch.mockImplementationOnce(() => { entered.resolve(); return first.promise }).mockResolvedValueOnce(answer({ tasks: ['new'] }))
    const { request } = await import('./http')
    const old = request('GET', '/workspace'); const rejected = expect(old).rejects.toHaveProperty('status', 409)
    await entered.promise; fixture.content++
    const next = request('GET', '/workspace'), joined = request('GET', '/workspace')
    expect(fixture.fetch).toHaveBeenCalledOnce(); first.resolve(answer({ tasks: ['old'] }))
    await rejected; await expect(next).resolves.toEqual({ tasks: ['new'] }); await expect(joined).resolves.toEqual({ tasks: ['new'] })
    expect(fixture.fetch).toHaveBeenCalledTimes(2)
  })
  it('does not revoke the page identity for a background diagnostics401', async () => {
    fixture.fetch.mockResolvedValue(answer({ error: 'unauthorized' }, 401))
    const { request } = await import('./http')
    await expect(request('POST', '/diagnostics', {}, { background: true })).rejects.toHaveProperty('status', 401)
    expect(fixture.ended).not.toHaveBeenCalled()
    expect(fixture.fetch.mock.calls[0]![0].headers.get('x-tm-diagnostics-only')).toBe('1')
  })
  it('does not send an old actor journal after an asynchronous worker capability check', async () => {
    const pending = deferred<boolean>(); fixture.capability.mockReturnValue(pending.promise)
    const { request } = await import('./http')
    const sent = request('POST', '/diagnostics', {}, { background: true })
    fixture.epoch = 'B'; pending.resolve(true)
    await expect(sent).rejects.toHaveProperty('name', 'AbortError'); expect(fixture.fetch).not.toHaveBeenCalled()
  })
  it('does not ask an older installed worker to refresh credentials for diagnostics', async () => {
    fixture.capability.mockResolvedValue(false)
    const { request } = await import('./http')
    await expect(request('POST', '/diagnostics', {}, { background: true })).rejects.toBeInstanceOf(TypeError)
    expect(fixture.fetch).not.toHaveBeenCalled()
  })
})
