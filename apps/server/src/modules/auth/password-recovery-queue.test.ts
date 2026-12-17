import { describe, expect, it, vi } from 'vitest'
import { PasswordRecoveryQueue } from './password-recovery-queue'

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
describe('bounded password recovery queue lifecycle', () => {
  it('counts public reservations, releases failed reservations and never exceeds capacity', async () => {
    const queue = new PasswordRecoveryQueue(1)
    const slot = queue.reserve()!
    expect(queue.reserve()).toBeNull()
    slot.release()
    slot.release()
    const next = queue.reserve()!
    expect(next.start(async () => {})).toBe(true)
    next.release() // A public finally must not release a slot now owned by the worker.
    expect(queue.reserve()).toBeNull()
    await queue.drain()
    expect(queue.reserve()).not.toBeNull()
    await queue.close()
  })
  it('runs exactly one SMTP job and preserves FIFO, including when one send fails', async () => {
    const queue = new PasswordRecoveryQueue(3)
    const first = gate()
    const started = gate()
    const events: number[] = []
    queue.reserve()!.start(async () => { events.push(1); started.release(); await first.promise; throw Error('private SMTP diagnostics') })
    queue.reserve()!.start(async () => { events.push(2) })
    queue.reserve()!.start(async () => { events.push(3) })
    await started.promise
    expect(events).toEqual([1])
    expect(queue.reserve()).toBeNull()
    first.release()
    await queue.drain()
    expect(events).toEqual([1, 2, 3])
    await queue.close()
  })
  it('cancels queued work, aborts running work, and drains before close resolves', async () => {
    const queue = new PasswordRecoveryQueue(3)
    const first = gate()
    const started = gate()
    const skipped = vi.fn()
    let signal: AbortSignal | undefined
    queue.reserve()!.start(async current => { signal = current; started.release(); await first.promise })
    queue.reserve()!.start(async () => { skipped() })
    const reservation = queue.reserve()!
    await started.promise
    let closed = false
    const closing = queue.close().then(() => { closed = true })
    expect(signal!.aborted).toBe(true)
    expect(closed).toBe(false)
    expect(queue.reserve()).toBeNull()
    expect(reservation.start(async () => { skipped() })).toBe(false)
    first.release()
    await closing
    expect(skipped).not.toHaveBeenCalled()
    await queue.close()
  })
})
