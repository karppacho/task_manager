import { describe, expect, it } from 'vitest'
import type { TaskAttentionSummary } from '@task-manager/shared/model'
import { AttentionStore } from './store'
import type { AttentionSource } from './source'

const result = (id: string): TaskAttentionSummary => ({ tasks: [{ taskId: id, unseenCount: 1, latest: { id: 'event-' + id, taskId: id, type: 'task_started', actorId: null, at: '2026-11-12T10:00:00Z', seenAt: null, payload: {} } }] })
const deferred = <T,>() => { let resolve!: (value: T) => void; let reject!: (value: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const source = (summary: AttentionSource['summary']): AttentionSource => ({ summary, page: async () => ({ items: [], nextCursor: null }), ack: async () => ({ eventIds: [] }) })

describe('attention request ownership', () => {
  it('coalesces overlapping invalidations into one sequential follow-up', async () => {
    const a = deferred<TaskAttentionSummary>(), b = deferred<TaskAttentionSummary>(); let count = 0
    const store = new AttentionStore(source(() => ++count === 1 ? a.promise : b.promise), () => 'session-a')
    const first = store.refresh(); const second = store.refresh(); void store.refresh()
    expect(count).toBe(1)
    a.resolve(result('old')); await Promise.resolve(); await Promise.resolve()
    expect(count).toBe(2)
    b.resolve(result('new')); await first; await second
    expect([...store.getSnapshot().tasks.keys()]).toEqual(['new'])
  })
  it('clears protected content and rejects a response from the previous content/session', async () => {
    const pending = deferred<TaskAttentionSummary>(); let scope = 'alice-content-1'
    const store = new AttentionStore(source(() => pending.promise), () => scope)
    const first = store.refresh(); scope = 'bob-content-2'; store.clear(); pending.resolve(result('alice-private')); await first
    expect(store.getSnapshot().scope).toBe(scope); expect(store.getSnapshot().tasks.size).toBe(0)
  })
  it('does not publish a late private response even before the reset effect runs', async () => {
    const pending = deferred<TaskAttentionSummary>(); let scope = 'before'
    const store = new AttentionStore(source(() => pending.promise), () => scope)
    const work = store.refresh(); scope = 'after'; pending.resolve(result('private')); await work
    expect(store.getSnapshot().tasks.size).toBe(0)
  })
  it('keeps real errors visible, never adds demo data and omits permanently removed tasks', async () => {
    let fail = false
    const store = new AttentionStore(source(async () => { if (fail) throw Error('offline'); return result('removed') }), () => 'same', id => id === 'removed')
    await store.refresh(); expect(store.getSnapshot().tasks.size).toBe(0)
    fail = true; await store.refresh(); expect(store.getSnapshot().error).toEqual(Error('offline')); expect(store.getSnapshot().tasks.size).toBe(0)
  })
})
