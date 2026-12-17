import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEBOUNCE_MS } from './reactions'
import { Reloader } from './runner'

// The reload of one client as the web does it: an event starts a timer, a later event within 300 ms restarts it, and when it runs
// the data is fetched once — whatever the number of events that led to it.
describe('a debounced reload', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const deferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    return { promise, resolve }
  }

  it('costs one request for a burst of events within 300 ms of each other, and counts every event', async () => {
    const reload = vi.fn(async () => {})
    const reloader = new Reloader(reload)
    reloader.trigger(0)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1)
    reloader.trigger(1)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1)
    reloader.trigger(2)
    expect(reload).not.toHaveBeenCalled() // each event moved the moment of the reload
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(reloader.triggers).toBe(3)
    expect(reloader.reloads).toBe(1)
    expect(reloader.screen).toHaveLength(3) // each of the three events has its delay «event → screen»
  })

  it('costs a request each for events further apart than that', async () => {
    const reload = vi.fn(async () => {})
    const reloader = new Reloader(reload)
    reloader.trigger(0)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10)
    reloader.trigger(1)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 10)
    expect(reload).toHaveBeenCalledTimes(2)
    expect([reloader.triggers, reloader.reloads]).toEqual([2, 2])
  })

  it('is busy from the first event until the answer is in, so the run waits for it', async () => {
    const answer = deferred()
    const reloader = new Reloader(() => answer.promise)
    expect(reloader.busy).toBe(false)
    reloader.trigger(0)
    expect(reloader.busy).toBe(true) // the timer is running
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(reloader.busy).toBe(true) // the request is out
    answer.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(reloader.busy).toBe(false)
    expect(reloader.screen).toHaveLength(1)
  })

  it('gives an event that comes while a reload is out its own reload, as the web would', async () => {
    const first = deferred()
    const reload = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const reloader = new Reloader(reload)
    reloader.trigger(0)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(reload).toHaveBeenCalledTimes(1)
    reloader.trigger(1) // the first request has not come back yet
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(reload).toHaveBeenCalledTimes(2)
    first.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(reloader.reloads).toBe(2)
    expect(reloader.screen).toHaveLength(2)
    expect(reloader.busy).toBe(false)
  })

  it('does not stop on a request that fails: the delay is written down and the reloader is free again', async () => {
    const reloader = new Reloader(async () => {
      throw new Error('connection reset')
    })
    reloader.trigger(0)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    await vi.advanceTimersByTimeAsync(0)
    expect(reloader.reloads).toBe(1)
    expect(reloader.screen).toHaveLength(1)
    expect(reloader.busy).toBe(false)
  })

  it('does nothing more once stopped', async () => {
    const reload = vi.fn(async () => {})
    const reloader = new Reloader(reload)
    reloader.trigger(0)
    reloader.stop()
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS * 2)
    expect(reload).not.toHaveBeenCalled()
    expect(reloader.busy).toBe(false)
  })
})
