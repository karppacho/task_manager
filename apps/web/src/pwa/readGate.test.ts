import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReadGate, retryAfterMs } from './readGate'
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
afterEach(() => vi.useRealTimers())
describe('bounded resource reads', () => {
  it('does not reuse a completed read when a reader immediately asks again', async () => {
    const gate = new ReadGate(); let calls = 0
    expect(await gate.run('resource', '0', async () => ++calls)).toBe(1)
    expect(await gate.run('resource', '0', async () => ++calls)).toBe(2)
    expect(calls).toBe(2)
  })
  it('joins a read and coalesces revisions into only one latest follow-up', async () => {
    const gate = new ReadGate(); const first = deferred<number>(); const latest = vi.fn(async () => 3)
    const a = gate.run('resource', '0', () => first.promise)
    const joined = gate.run('resource', '0', async () => 99)
    const b = gate.run('resource', '1', async () => 2)
    const c = gate.run('resource', '2', latest)
    expect(latest).not.toHaveBeenCalled()
    first.resolve(1)
    await expect(a).resolves.toBe(1); await expect(joined).resolves.toBe(1)
    await expect(b).resolves.toBe(3); await expect(c).resolves.toBe(3)
    expect(latest).toHaveBeenCalledOnce()
  })
  it('cancels one subscriber without cancelling the other subscriber or real network', async () => {
    const gate = new ReadGate(); const response = deferred<number>(); const controller = new AbortController(); let transport!: AbortSignal
    const a = gate.run('resource', '0', signal => { transport = signal; return response.promise }, controller.signal)
    const b = gate.run('resource', '0', async () => 99)
    await Promise.resolve(); controller.abort()
    await expect(a).rejects.toHaveProperty('name', 'AbortError'); expect(transport.aborted).toBe(false)
    response.resolve(1); await expect(b).resolves.toBe(1)
  })
  it('does not open another network operation when a timed-out transport ignores abort', async () => {
    vi.useFakeTimers(); const gate = new ReadGate(() => true, 100); const response = deferred<number>(); const work = vi.fn(async () => 2)
    const a = gate.run('resource', '0', () => response.promise); const failed = expect(a).rejects.toHaveProperty('name', 'TimeoutError')
    await vi.advanceTimersByTimeAsync(100); await failed
    const b = gate.run('resource', '1', work)
    await vi.advanceTimersByTimeAsync(10_000); expect(work).not.toHaveBeenCalled()
    response.resolve(1); await vi.advanceTimersByTimeAsync(0)
    await expect(b).resolves.toBe(2); expect(work).toHaveBeenCalledOnce()
  })
  it('honours Retry-After even when another invalidation changes the version', async () => {
    vi.useFakeTimers(); const gate = new ReadGate(); const work = vi.fn(async () => 2)
    await gate.run('resource', '0', async () => { gate.defer('resource', 30_000); return 1 })
    const next = gate.run('resource', '1', work)
    await vi.advanceTimersByTimeAsync(29_999); expect(work).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1); await expect(next).resolves.toBe(2)
  })
  it('does not start a queued read after the page becomes hidden', async () => {
    let visible = true; const gate = new ReadGate(() => visible); const first = deferred<number>(); const work = vi.fn(async () => 2)
    const a = gate.run('resource', '0', () => first.promise)
    const b = gate.run('resource', '1', work); const rejected = expect(b).rejects.toHaveProperty('name', 'AbortError')
    visible = false; first.resolve(1); await a; await rejected; expect(work).not.toHaveBeenCalled()
  })
  it('bounds Retry-After and accepts an HTTP date', () => {
    expect(retryAfterMs('999999')).toBe(300_000)
    expect(retryAfterMs('invalid')).toBe(0)
    expect(retryAfterMs('Thu, 01 Jan 1970 00:00:20 GMT', 10_000)).toBe(10_000)
  })
})
