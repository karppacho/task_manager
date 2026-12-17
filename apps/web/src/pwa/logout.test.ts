import { afterEach, describe, expect, it, vi } from 'vitest'
import { beginLocalLogout, LOGOUT_TIMEOUT_MS } from './logout'

afterEach(() => vi.useRealTimers())
describe('explicit local logout', () => {
  it('clears the private screen/cache immediately even when online=true and fetch never settles', async () => {
    vi.useFakeTimers()
    let visible = true
    let cached = true
    let signal!: AbortSignal
    const send = vi.fn((value: AbortSignal) => { signal = value; return new Promise<never>(() => {}) })
    const pending = beginLocalLogout(send, () => { visible = false; cached = false })
    expect(send).toHaveBeenCalledOnce()
    expect(visible).toBe(false)
    expect(cached).toBe(false)
    await vi.advanceTimersByTimeAsync(LOGOUT_TIMEOUT_MS)
    expect(await pending).toBe(false) // Other devices / server logout remain unconfirmed.
    expect(signal.aborted).toBe(true)
  })

  it('never lets a late server success restore private state after a bounded local logout', async () => {
    vi.useFakeTimers()
    let complete!: () => void
    const clear = vi.fn()
    const pending = beginLocalLogout(() => new Promise<void>((resolve) => { complete = resolve }), clear)
    await vi.advanceTimersByTimeAsync(LOGOUT_TIMEOUT_MS)
    expect(await pending).toBe(false)
    complete()
    await Promise.resolve()
    expect(clear).toHaveBeenCalledOnce()
  })
})
