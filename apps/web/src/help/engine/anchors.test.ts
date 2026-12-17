import { describe, expect, it } from 'vitest'
import { ANCHOR_WAIT_MS, resolveAnchor, type AnchorEnv } from './anchors'

/** A fake clock: `sleep` moves time forward and counts polls. */
function fakeEnv(appearsAt: number | null, onSleep?: () => void) {
  let time = 0
  const state = { finds: 0 }
  const env: AnchorEnv<string> = {
    find: () => {
      state.finds++
      return appearsAt !== null && time >= appearsAt ? 'el' : null
    },
    now: () => time,
    sleep: async (ms) => {
      time += ms
      onSleep?.()
    },
  }
  return { env, state, time: () => time }
}

describe('resolveAnchor', () => {
  it('finds a visible anchor at once without waiting', async () => {
    const { env, time } = fakeEnv(0)
    expect(await resolveAnchor(['a'], env, new AbortController().signal)).toEqual({ kind: 'found', el: 'el' })
    expect(time()).toBe(0)
  })

  it('waits for an anchor that appears later', async () => {
    const { env } = fakeEnv(500)
    expect(await resolveAnchor(['a'], env, new AbortController().signal)).toEqual({ kind: 'found', el: 'el' })
  })

  it('gives up after 2 seconds: the step goes without a frame', async () => {
    const { env, time } = fakeEnv(null)
    expect(await resolveAnchor(['a'], env, new AbortController().signal)).toEqual({ kind: 'missing' })
    expect(time()).toBeGreaterThanOrEqual(ANCHOR_WAIT_MS)
    expect(time()).toBeLessThan(ANCHOR_WAIT_MS + 100)
  })

  it('a step without an anchor does not wait', async () => {
    const { env, state } = fakeEnv(null)
    expect(await resolveAnchor([], env, new AbortController().signal)).toEqual({ kind: 'missing' })
    expect(state.finds).toBe(0)
  })

  it('a cancelled wait returns aborted and stops looking', async () => {
    const controller = new AbortController()
    const { env, state } = fakeEnv(null, () => controller.abort())
    expect(await resolveAnchor(['a'], env, controller.signal)).toEqual({ kind: 'aborted' })
    expect(state.finds).toBe(1)
  })

  it('an already cancelled signal does not even look', async () => {
    const controller = new AbortController()
    controller.abort()
    const { env, state } = fakeEnv(0)
    expect(await resolveAnchor(['a'], env, controller.signal)).toEqual({ kind: 'aborted' })
    expect(state.finds).toBe(0)
  })

  it('does not report an anchor that appeared after the cancel', async () => {
    const controller = new AbortController()
    // the anchor shows up exactly when the wait is cancelled
    const { env } = fakeEnv(50, () => controller.abort())
    expect(await resolveAnchor(['a'], env, controller.signal)).toEqual({ kind: 'aborted' })
  })
})
