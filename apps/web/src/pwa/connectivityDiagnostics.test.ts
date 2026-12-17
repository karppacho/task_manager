import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectivityDiagnosticsInput } from '@task-manager/shared/model'

const KEY = 'tm-connectivity-diagnostics-v1'
let diagnostics: typeof import('./connectivityDiagnostics')
let stored: Map<string, string>
let page: EventTarget & { visibilityState: string }
let browser: EventTarget
let network: { onLine: boolean }
let stop: (() => void) | undefined
const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

beforeEach(async () => {
  vi.resetModules()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-17T12:00:00Z'))
  stored = new Map()
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  browser = new EventTarget()
  network = { onLine: true }
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', browser)
  vi.stubGlobal('navigator', network)
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  })
  diagnostics = await import('./connectivityDiagnostics')
})
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.unstubAllGlobals() })

describe('bounded connectivity diagnostics', () => {
  it('buffers errors without sending and strips text, URLs, unsafe ids and invalid numbers', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('http.error', {
      route: 'workspace', reason: 'transport', durationMs: 4.5, status: 503,
      requestId: 'secret?token=private', code: Infinity, inflight: -1,
      ...{ url: '/private?token=secret', message: 'username', token: 'cookie', at: 1 },
    })
    expect(sender).not.toHaveBeenCalled()
    await diagnostics.flushConnectivityDiagnostics()
    const payload = sender.mock.calls[0]![0] as unknown as ConnectivityDiagnosticsInput
    expect(payload.details.events).toEqual([{ kind: 'http.error', at: Date.now(), route: 'workspace', reason: 'transport', durationMs: 4.5, status: 503 }])
    expect(ConnectivityDiagnosticsInput.safeParse(payload).success).toBe(true)
    expect(JSON.stringify(payload)).not.toMatch(/secret|cookie|username|private/)
  })

  it('keeps only 100 recent events, counts dropped records and sends at most 12 at a time', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    for (let index = 0; index < 105; index++) diagnostics.recordConnectivity('ws.attempt', { delayMs: index })
    const ring = JSON.parse(stored.get(KEY)!)
    expect(ring.events).toHaveLength(100)
    expect(ring.events[0].delayMs).toBe(5)
    expect(ring.dropped).toBe(5)
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender.mock.calls[0]![0].details.events).toHaveLength(12)
    expect(sender.mock.calls[0]![0].details.events.at(-1)!.delayMs).toBe(104)
    expect(sender.mock.calls[0]![0].details.dropped).toBe(5)
    expect(JSON.parse(stored.get(KEY)!).events).toHaveLength(88)
  })

  it('fits the entire JSON packet in 2048 UTF8 bytes, including its envelope', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    for (let index = 0; index < 30; index++) diagnostics.recordConnectivity('http.done', {
      requestId: 'a'.repeat(64), route: 'notifications', reason: 'stable', durationMs: 86_400_000,
      status: 599, code: 4999, source: 'network', inflight: 1000, visible: false, delayMs: 86_400_000,
    })
    await diagnostics.flushConnectivityDiagnostics()
    const packet = sender.mock.calls[0]![0]
    expect(new TextEncoder().encode(JSON.stringify(packet)).byteLength).toBeLessThanOrEqual(2048)
    expect(packet.details.events.length).toBeGreaterThan(0)
    expect(packet.details.events.length).toBeLessThan(12)
    expect(ConnectivityDiagnosticsInput.safeParse(packet).success).toBe(true)
  })

  it('sanitizes stored history but discards it at first confirmed actor, preserving this page events', async () => {
    stored.set(KEY, JSON.stringify({ runId: 'safe_run_id', events: [
      { kind: 'http.error', at: Date.now() - 86_400_001 },
      { kind: 'http.error', at: Date.now() + 1 },
      { kind: 'ws.close', at: Date.now() - 10, code: 1006, reason: 'transport', message: 'private' },
    ] }))
    expect(diagnostics.connectivityRunId()).not.toBe('safe_run_id')
    expect(JSON.parse(stored.get(KEY)!).events).toEqual([{ kind: 'ws.close', at: Date.now() - 10, code: 1006, reason: 'transport' }])
    diagnostics.recordConnectivity('ws.attempt', { reason: 'retry' })
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    await settle()
    expect(sender.mock.calls[0]![0].details.events).toEqual([{ kind: 'ws.attempt', at: Date.now(), reason: 'retry' }])
    expect(sender.mock.calls[0]![0].details.dropped).toBeUndefined()
  })

  it('expires records after 24 hours within the same page run', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('ws.close', { code: 1006 })
    await vi.advanceTimersByTimeAsync(86_400_001)
    diagnostics.recordConnectivity('ws.attempt')
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender.mock.calls[0]![0].details.events).toEqual([{ kind: 'ws.attempt', at: Date.now() }])
    expect(sender.mock.calls[0]![0].details.dropped).toBe(1)
  })

  it('waits for an authenticated visible online page and flushes on recovery signals', async () => {
    let authorized = false
    page.visibilityState = 'hidden'
    network.onLine = false
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => authorized })
    diagnostics.recordConnectivity('http.error', { reason: 'transport' })
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).not.toHaveBeenCalled()
    authorized = true
    network.onLine = true
    browser.dispatchEvent(new Event('online'))
    await settle()
    expect(sender).not.toHaveBeenCalled()
    page.visibilityState = 'visible'
    page.dispatchEvent(new Event('visibilitychange'))
    await settle()
    expect(sender).toHaveBeenCalledTimes(1)
    stop()
    browser.dispatchEvent(new Event('focus'))
    expect(sender).toHaveBeenCalledTimes(1)
  })

  it('limits attempts to one per 30 seconds, including repeated focus/recovery bursts', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    for (let index = 0; index < 50; index++) diagnostics.recordConnectivity('ws.attempt')
    await diagnostics.flushConnectivityDiagnostics()
    for (let index = 0; index < 10; index++) { browser.dispatchEvent(new Event('focus')); await diagnostics.flushConnectivityDiagnostics() }
    expect(sender).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(29_999)
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(sender).toHaveBeenCalledTimes(2) // No autonomous draining/retry timer.
  })

  it('flushes once after a real network recovery, while cache reads and errors never trigger sending', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('http.error', { reason: 'transport' })
    diagnostics.recordConnectivity('http.done', { source: 'cache' })
    await vi.runAllTicks()
    expect(sender).not.toHaveBeenCalled()
    diagnostics.recordConnectivity('http.done', { source: 'network' })
    await vi.runAllTicks()
    await settle()
    expect(sender).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    diagnostics.recordConnectivity('http.done', { source: 'network' })
    await vi.runAllTicks()
    expect(sender).toHaveBeenCalledTimes(1)
  })

  it.each([401, 429])('stops after a %s without retrying or producing recursive diagnostics', async status => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => { throw { status } })
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('http.error', { reason: 'transport' })
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).toHaveBeenCalledTimes(1)
    const saved = stored.get(KEY)
    await vi.advanceTimersByTimeAsync(120_000)
    browser.dispatchEvent(new Event('focus'))
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).toHaveBeenCalledTimes(1)
    expect(stored.get(KEY)).toBe(saved)
  })

  it('retains a transport failure for a later external trigger without a background retry loop', async () => {
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => { throw new TypeError('not recorded') })
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('ws.close', { code: 1006 })
    await diagnostics.flushConnectivityDiagnostics()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(sender).toHaveBeenCalledTimes(1)
    expect(JSON.parse(stored.get(KEY)!).events).toHaveLength(1)
    browser.dispatchEvent(new Event('focus'))
    await settle()
    expect(sender).toHaveBeenCalledTimes(2)
  })

  it('clears on account revision and fences completion of an old account packet', async () => {
    let revision = 'old-account'
    let finish!: () => void
    const sender = vi.fn((_payload: ConnectivityDiagnosticsInput) => new Promise<void>(resolve => { finish = resolve }))
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true, revision: () => revision })
    const previousRun = diagnostics.connectivityRunId()
    diagnostics.recordConnectivity('ws.attempt')
    const sending = diagnostics.flushConnectivityDiagnostics()
    await settle()
    revision = 'new-account'
    diagnostics.recordConnectivity('network', { reason: 'online' })
    expect(diagnostics.connectivityRunId()).not.toBe(previousRun)
    expect(JSON.parse(stored.get(KEY)!).events).toEqual([{ kind: 'network', at: Date.now(), reason: 'online' }])
    finish()
    await sending
    expect(JSON.parse(stored.get(KEY)!).events).toHaveLength(1)
    diagnostics.clearConnectivityDiagnostics()
    expect(stored.has(KEY)).toBe(false)
  })

  it('continues without browser storage, and discards oversized storage before parsing', async () => {
    stored.set(KEY, 'x'.repeat(64_001))
    expect(diagnostics.connectivityRunId()).toMatch(/^[a-zA-Z0-9_-]{8,64}$/)
    vi.stubGlobal('sessionStorage', { getItem() { throw new Error('blocked') }, setItem() { throw new Error('full') }, removeItem() { throw new Error('blocked') } })
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => true })
    diagnostics.recordConnectivity('ws.attempt')
    await diagnostics.flushConnectivityDiagnostics()
    expect(sender).toHaveBeenCalledTimes(1)
    expect(() => diagnostics.clearConnectivityDiagnostics()).not.toThrow()
  })

  it('rechecks authority just before delivery, preserving the ring if the page becomes ineligible', async () => {
    let authorized = true
    const sender = vi.fn(async (_payload: ConnectivityDiagnosticsInput) => {})
    stop = diagnostics.startConnectivityDiagnostics(sender, { canSend: () => authorized })
    diagnostics.recordConnectivity('ws.attempt')
    const sending = diagnostics.flushConnectivityDiagnostics()
    authorized = false
    await sending
    expect(sender).not.toHaveBeenCalled()
    expect(JSON.parse(stored.get(KEY)!).events).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)
    authorized = true
    const oldSending = diagnostics.flushConnectivityDiagnostics()
    diagnostics.clearConnectivityDiagnostics()
    await oldSending
    expect(sender).not.toHaveBeenCalled()
    expect(stored.has(KEY)).toBe(false)
  })
})
