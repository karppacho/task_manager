import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Task, TaskHistoryPage } from '@task-manager/shared/model'
import { createLoadRoadmapTasks } from './historyContent'

const state = vi.hoisted(() => ({ session: 'A', content: 1, contentListeners: new Set<() => void>(), sessionListeners: new Set<() => void>() }))
vi.mock('../api', () => ({ api: { history: vi.fn() } }))
vi.mock('../personalData', () => ({ contentGeneration: () => state.content, onContentChange: (fn: () => void) => { state.contentListeners.add(fn); return () => state.contentListeners.delete(fn) } }))
vi.mock('../pwa/session', () => ({ sessionRevision: () => state.session, onSessionEnded: (fn: () => void) => { state.sessionListeners.add(fn); return () => state.sessionListeners.delete(fn) } }))
const task = (id: string) => ({ id, parentId: null } as Task)
const page = (id: string, next: string | null = null): TaskHistoryPage => ({ tasks: [task('context'), task(id)], matchingIds: [id], next, complete: next === null })
const now = () => new Date('2026-11-12T12:00:00Z')

beforeEach(() => { state.session = 'A'; state.content = 1; state.contentListeners.clear(); state.sessionListeners.clear() })
describe('roadmap historical adapter', () => {
  it('uses overlap bounds, reads every page and leaves context-only tasks out of timeline rows', async () => {
    const read = vi.fn().mockResolvedValueOnce(page('one', 'next')).mockResolvedValueOnce(page('two'))
    const load = createLoadRoadmapTasks(read, now)
    const result = await load({ period: { preset: 'custom', from: '2023-06-01', to: '2023-06-30' }, showDone: true }, new AbortController().signal)
    expect(read.mock.calls[0]![0]).toMatchObject({ scope: 'all', windowFrom: '2023-06-01', windowTo: '2023-06-30' })
    expect(read.mock.calls[0]![0]).not.toHaveProperty('dueFrom')
    expect(result).toMatchObject({ tasks: [task('one'), task('two')], complete: true })
    expect(result.context?.map(task => task.id)).toEqual(['context', 'one', 'two'])
    expect(state.contentListeners.size).toBe(0)
    expect(state.sessionListeners.size).toBe(0)
  })
  it('all-time has no date cutoff; presets use the current Moscow day', async () => {
    const read = vi.fn().mockResolvedValue(page('old'))
    const load = createLoadRoadmapTasks(read, now)
    await load({ period: { preset: 'all', from: '', to: '' }, showDone: false }, new AbortController().signal)
    expect(read.mock.calls[0]![0]).toEqual({ scope: 'all' })
    await load({ period: { preset: 'last7', from: '', to: '' }, showDone: false }, new AbortController().signal)
    expect(read.mock.calls[1]![0]).toMatchObject({ windowFrom: '2026-11-06', windowTo: '2026-11-12' })
  })
  it.each(['content', 'session', 'parent-abort'])('rejects replies after %s invalidation, aborting the reader', async kind => {
    let finish!: (page: TaskHistoryPage) => void
    const read = vi.fn((_query, _signal) => new Promise<TaskHistoryPage>(resolve => { finish = resolve }))
    const controller = new AbortController()
    const pending = createLoadRoadmapTasks(read, now)({ period: { preset: 'all', from: '', to: '' }, showDone: true }, controller.signal)
    const observed = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    if (kind === 'parent-abort') controller.abort()
    else if (kind === 'session') { state.session = 'B'; for (const listener of state.sessionListeners) listener() }
    else { state.content++; for (const listener of state.contentListeners) listener() }
    expect(read.mock.calls[0]![1].aborted).toBe(true)
    finish(page('private-stale'))
    await observed
  })
  it('rejects incomplete/reversed calendar bounds and propagates network errors', async () => {
    const read = vi.fn().mockRejectedValue(new Error('network'))
    const load = createLoadRoadmapTasks(read, now)
    await expect(load({ period: { preset: 'custom', from: '2023-06-01', to: '' }, showDone: true }, new AbortController().signal)).rejects.toThrow()
    await expect(load({ period: { preset: 'custom', from: '2023-06-30', to: '2023-06-01' }, showDone: true }, new AbortController().signal)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    await expect(load({ period: { preset: 'all', from: '', to: '' }, showDone: true }, new AbortController().signal)).rejects.toThrow('network')
  })
})
