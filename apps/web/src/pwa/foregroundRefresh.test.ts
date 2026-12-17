import { describe, expect, it, vi } from 'vitest'
import { ForegroundRefresh } from './foregroundRefresh'

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

describe('foreground reads', () => {
  it('runs one request and one follow-up for a burst, preserving a new scope', async () => {
    const a = deferred<string>(), b = deferred<string>()
    let scope = 'alice'
    const read = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)
    const publish = vi.fn()
    const reads = new ForegroundRefresh(read, publish, () => scope, () => true)
    const first = reads.refresh()
    scope = 'bob'; reads.reset()
    for (let i = 0; i < 50; i++) void reads.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    a.resolve('alice-private')
    await Promise.resolve(); await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(2)
    expect(publish).not.toHaveBeenCalled()
    b.resolve('bob'); await first
    expect(publish).toHaveBeenCalledExactlyOnceWith('bob')
  })

  it('does not start reads while hidden and resumes once after a hidden burst', async () => {
    let visible = false
    const read = vi.fn().mockResolvedValue('now'), publish = vi.fn()
    const reads = new ForegroundRefresh(read, publish, () => 'same', () => visible)
    await reads.refresh(); await reads.refresh()
    expect(read).not.toHaveBeenCalled()
    visible = true; await reads.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    expect(publish).toHaveBeenCalledOnce()
  })

  it('pauses on unmount and fences late successes and failures', async () => {
    const a = deferred<string>(), publish = vi.fn(), failed = vi.fn()
    const reads = new ForegroundRefresh(() => a.promise, publish, () => 'same', () => true, failed)
    const first = reads.refresh(); reads.pause()
    a.resolve('private'); await first
    expect(publish).not.toHaveBeenCalled()
    reads.resume()
    await reads.refresh()
    expect(publish).toHaveBeenCalledOnce()
    expect(failed).not.toHaveBeenCalled()
  })
})
