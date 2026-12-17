import { describe, expect, it, vi } from 'vitest'
import type { Task, TaskHistoryPage } from '@task-manager/shared/model'
import { createTaskHistoryLoader } from './useTaskHistory'

vi.mock('../api', () => ({ api: { history: vi.fn() } }))
vi.mock('../chat/useLive', () => ({ useLive: vi.fn() }))
vi.mock('../personalData', () => ({ contentGeneration: () => 1, onContentChange: vi.fn(), useContentGeneration: vi.fn() }))
vi.mock('../pwa/session', () => ({ onSessionEnded: vi.fn(), sessionRevision: () => 'session-A' }))
const page = (id: string, next: string | null = null): TaskHistoryPage => ({ tasks: [{ id, parentId: null } as Task], matchingIds: [id], next, complete: next === null })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }

describe('task page history privacy and completeness', () => {
  it('publishes and keeps no partial task rows/counts while a later page is pending', async () => {
    const second = deferred<TaskHistoryPage>(), keep = vi.fn()
    const read = vi.fn().mockResolvedValueOnce(page('first', 'next')).mockImplementationOnce(() => second.promise)
    const loader = createTaskHistoryLoader(read, () => 'session-A/access-1')
    const pending = loader.load({ scope: 'all' }, {}, keep)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(loader.getSnapshot()).toMatchObject({ page: null, loading: true, error: null })
    expect(keep).not.toHaveBeenCalled()
    second.resolve(page('second'))
    await pending
    expect(loader.getSnapshot().page?.matchingIds).toEqual(['first', 'second'])
    expect(keep).toHaveBeenCalledTimes(1)
  })
  it.each(['session-B/access-1', 'session-A/access-2'])('clears data and rejects stale content after %s', async next => {
    const answer = deferred<TaskHistoryPage>(), keep = vi.fn()
    let revision = 'session-A/access-1'
    const loader = createTaskHistoryLoader(vi.fn(() => answer.promise), () => revision)
    const pending = loader.load({}, {}, keep)
    revision = next
    loader.clear()
    answer.resolve(page('private-stale'))
    await pending
    expect(loader.getSnapshot()).toMatchObject({ key: null, page: null, loading: false })
    expect(keep).not.toHaveBeenCalled()
  })
  it('discards an old workspace response before the next load effect and after live invalidation', async () => {
    const answer = deferred<TaskHistoryPage>(), keep = vi.fn()
    let active = true
    const loader = createTaskHistoryLoader(vi.fn(() => answer.promise), () => 'A')
    const pending = loader.load({}, {}, keep, () => active)
    active = false
    loader.clear()
    answer.resolve(page('removed-old-done'))
    await pending
    expect(keep).not.toHaveBeenCalled()
    expect(loader.getSnapshot().page).toBeNull()
  })
  it('keeps a failed full load as a real error with no stale data and supports retry', async () => {
    const error = new Error('403'), keep = vi.fn(), key = {}
    const loader = createTaskHistoryLoader(vi.fn().mockResolvedValueOnce(page('first', 'next')).mockRejectedValueOnce(error).mockResolvedValueOnce(page('fresh')), () => 'A')
    await loader.load({}, key, keep)
    expect(loader.getSnapshot()).toMatchObject({ page: null, error, loading: false })
    expect(keep).not.toHaveBeenCalled()
    await loader.load({}, key, keep)
    expect(loader.getSnapshot().page?.matchingIds).toEqual(['fresh'])
    expect(loader.getSnapshot().error).toBeNull()
  })
})
