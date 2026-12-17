import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeSession } from '../pwa/sessionTransport'

vi.mock('../pwa/sessionTransport', async (original) => ({
  ...await original<typeof import('../pwa/sessionTransport')>(),
  probeSession: vi.fn(),
}))
const confirmed = () => new Response('{"me":{"id":"u1"}}', { headers: { 'Content-Type': 'application/json' } })
const opened = async (count = 1) => vi.waitFor(() => expect(Socket.opened).toHaveLength(count))

class Socket {
  static opened: Socket[] = []
  readonly url: string
  onopen: (() => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  close = vi.fn()
  constructor(url: string) { this.url = url; Socket.opened.push(this) }
}
beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  Socket.opened = []
  const page = new EventTarget()
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const values = new Map<string, string>()
  vi.stubGlobal('window', {
    addEventListener: page.addEventListener.bind(page),
    dispatchEvent: page.dispatchEvent.bind(page),
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
  })
  vi.stubGlobal('document', document)
  vi.stubGlobal('location', { protocol: 'https:', host: 'tasks.test' })
  vi.stubGlobal('localStorage', { get length() { return values.size }, key: (i: number) => [...values.keys()][i] ?? null, removeItem: (key: string) => { values.delete(key) }, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } })
  vi.stubGlobal('navigator', {})
  vi.stubGlobal('WebSocket', Socket)
  vi.mocked(probeSession).mockReset().mockImplementation(async () => confirmed())
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules() })

describe('live revocation and recovery', () => {
  it('correlates the WebSocket with the same anonymous diagnostics run as HTTP', async () => {
    const { LiveConnection } = await import('./useLive')
    const { connectivityRunId } = await import('../pwa/connectivityDiagnostics')
    const live = new LiveConnection()
    live.subscribe(() => {}); await opened()
    const url = new URL(Socket.opened[0]!.url)
    expect([...url.searchParams.keys()]).toEqual(['v', 'runId'])
    expect(url.searchParams.get('runId')).toBe(connectivityRunId())
    expect(url.searchParams.get('runId')).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    live.stop()
  })
  it('preserves exponential backoff through short opens and repeated online/visible wake events', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    live.subscribe(() => {}); await opened()
    Socket.opened[0]!.onopen?.(); Socket.opened[0]!.onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    Socket.opened[1]!.onopen?.(); Socket.opened[1]!.onclose?.({ code: 1006 })
    for (let i = 0; i < 20; i++) { window.dispatchEvent(new Event('online')); document.dispatchEvent(new Event('visibilitychange')); live.retryNow() }
    await vi.advanceTimersByTimeAsync(1999)
    expect(Socket.opened).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(Socket.opened).toHaveLength(3)
    live.stop()
  })

  it('enforces a sixty-second cooldown after five short connections, including browser wake events', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    live.subscribe(() => {}); await opened()
    for (let i = 0; i < 5; i++) {
      Socket.opened[i]!.onopen?.(); Socket.opened[i]!.onclose?.({ code: 1006 })
      if (i < 4) await vi.advanceTimersByTimeAsync(1000 * 2 ** i)
    }
    for (let i = 0; i < 100; i++) live.retryNow()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(Socket.opened).toHaveLength(5)
    await vi.advanceTimersByTimeAsync(1)
    expect(Socket.opened).toHaveLength(6)
    live.stop()
  })

  it('closes immediately when hidden, ignores hidden messages and resumes once', async () => {
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection(), events = vi.fn()
    live.subscribe(events); await opened()
    const old = Socket.opened[0]!
    old.onopen?.()
    Object.assign(document, { visibilityState: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    old.onmessage?.({ data: '{"type":"data.changed"}' })
    live.retryNow(); await vi.advanceTimersByTimeAsync(120_000)
    expect(old.close).toHaveBeenCalledOnce()
    expect(events).not.toHaveBeenCalled()
    expect(Socket.opened).toHaveLength(1)
    Object.assign(document, { visibilityState: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    await opened(2)
    expect(Socket.opened).toHaveLength(2)
    live.stop()
  })

  it('never probes on hidden startup and bounds a stuck CONNECTING socket', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1)
    Object.assign(document, { visibilityState: 'hidden' })
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    live.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(60_000)
    expect(probeSession).not.toHaveBeenCalled()
    Object.assign(document, { visibilityState: 'visible' })
    document.dispatchEvent(new Event('visibilitychange')); await opened()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(Socket.opened[0]!.close).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1000)
    expect(Socket.opened).toHaveLength(2)
    live.stop()
  })

  it('does not let a quick hide/show cycle bypass the next retry deadline', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    live.subscribe(() => {}); await opened()
    Socket.opened[0]!.onopen?.()
    Object.assign(document, { visibilityState: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    Object.assign(document, { visibilityState: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(999)
    expect(Socket.opened).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(Socket.opened).toHaveLength(2)
    live.stop()
  })

  it('resets the retry delay only after thirty seconds of stable connection', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    live.subscribe(() => {}); await opened()
    Socket.opened[0]!.onopen?.(); Socket.opened[0]!.onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    Socket.opened[1]!.onopen?.()
    await vi.advanceTimersByTimeAsync(30_000)
    Socket.opened[1]!.onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(Socket.opened).toHaveLength(3)
    live.stop()
  })
  it('stops existing sockets and prevents a new constructor during a shared auth pause, then resumes with a new revision', async () => {
    const { LiveConnection } = await import('./useLive')
    const session = await import('../pwa/session')
    const pause = await import('../pwa/authPause')
    await session.startSession()
    const oldRevision = session.sessionRevision()
    const live = new LiveConnection()
    const event = vi.fn()
    live.subscribe(event)
    await opened()
    const old = Socket.opened[0]!
    old.onopen?.()
    const id = pause.beginAuthPause(session.sessionEpoch())
    expect(old.close).toHaveBeenCalledOnce()
    live.retryNow()
    old.onmessage?.({ data: '{"type":"old-private-event"}' })
    expect(Socket.opened).toHaveLength(1)
    expect(event).not.toHaveBeenCalled()
    pause.finishAuthPause(id)
    await opened(2)
    expect(Socket.opened).toHaveLength(2)
    expect(session.isCurrentSession(oldRevision)).toBe(false)
  })
  it('confirms a4401 revocation through the HTTP owner and stops reconnects until a new login', async () => {
    const { LiveConnection } = await import('./useLive')
    const session = await import('../pwa/session')
    const live = new LiveConnection()
    const events = vi.fn()
    live.subscribe(events)
    await opened()
    const socket = Socket.opened[0]!
    socket.onopen?.()
    expect(live.connected).toBe(true)
    vi.mocked(probeSession).mockResolvedValue(new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
    socket.onclose?.({ code: 4401 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(live.connected).toBe(false)
    expect(session.sessionEnded()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    live.retryNow()
    expect(Socket.opened).toHaveLength(1)
    socket.onmessage?.({ data: '{"type":"old-private-event"}' })
    expect(events).not.toHaveBeenCalled()
    await session.startSession()
    vi.mocked(probeSession).mockImplementation(async () => confirmed())
    live.retryNow()
    await opened(2)
    expect(Socket.opened).toHaveLength(2)
  })

  it('reconnects after an ordinary connection failure and marks it as a resync, even on an offline start', async () => {
    const { LiveConnection } = await import('./useLive')
    const live = new LiveConnection()
    const status = vi.fn()
    live.onStatus(status)
    live.subscribe(() => {})
    await opened()
    Socket.opened[0]!.onclose?.({ code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(Socket.opened).toHaveLength(2)
    Socket.opened[1]!.onopen?.()
    expect(status).toHaveBeenLastCalledWith(true, true)
  })

  it('cancels a queued retry immediately on HTTP revocation or explicit local logout', async () => {
    const { LiveConnection } = await import('./useLive')
    const session = await import('../pwa/session')
    const live = new LiveConnection()
    live.subscribe(() => {})
    await opened()
    Socket.opened[0]!.onclose?.({ code: 1006 })
    session.endSession(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(Socket.opened).toHaveLength(1)
  })

  it('does not let a late4401 from the previous socket revoke a newer confirmed epoch', async () => {
    const { LiveConnection } = await import('./useLive')
    const session = await import('../pwa/session')
    const live = new LiveConnection()
    live.subscribe(() => {})
    await opened()
    const old = Socket.opened[0]!
    await session.startSession()
    old.onclose?.({ code: 4401 })
    expect(session.sessionEnded()).toBe(false)
  })

  it('keeps offline identity after a refused preflight, then reconnects through a fresh network-only probe', async () => {
    const { LiveConnection } = await import('./useLive')
    const session = await import('../pwa/session')
    vi.mocked(probeSession).mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
    const live = new LiveConnection()
    live.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(1000)
    await opened()
    expect(probeSession).toHaveBeenCalledTimes(2)
    expect(session.sessionEnded()).toBe(false)
    live.stop()
  })
})
