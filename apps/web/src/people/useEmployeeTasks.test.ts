import { describe, expect, it, vi } from 'vitest'
import type { EmployeeTasksReadInput, EmployeeTasksReadResponse } from '@task-manager/shared/model'
import { createEmployeeTasksLoader } from './useEmployeeTasks'

vi.mock('../api', () => ({ DEMO: false }))
vi.mock('./employeeTasksApi', () => ({ readEmployeeTasks: vi.fn() }))

function model(active = 12): EmployeeTasksReadResponse {
  const group = { summary: { active, review: 2, done: 40, cancelled: 1, overdue: 3 }, taskIds: { assigned: ['visible-task'], selfAssigned: [], common: [] } }
  return {
    state: 'active',
    employees: [
      { ...group, employeeId: 'employee', weeklyRating: { score: 24, place: 3 } },
      { summary: { active: 0, review: 0, done: 0, cancelled: 0, overdue: 0 }, taskIds: { assigned: [], selfAssigned: [], common: [] }, employeeId: 'zero', weeklyRating: { score: 0, place: 12 } },
      { ...group, employeeId: 'negative', weeklyRating: { score: -8, place: 18 } },
      { ...group, employeeId: 'unranked', weeklyRating: null },
    ],
    team: group, personal: { activeTaskIds: ['visible-task'], reviewTaskIds: [] },
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

describe('local employee model loader', () => {
  it('keeps the one batched model, including zero, negative and absent rating, without per-person reads', async () => {
    const result = model()
    const read = vi.fn(async (_input?: Partial<EmployeeTasksReadInput>, _signal?: AbortSignal) => result)
    const loader = createEmployeeTasksLoader(read, () => 'A:1')
    const key = {}
    await loader.load({ state: 'active' }, key)
    expect(read).toHaveBeenCalledOnce()
    expect(read.mock.calls[0][0]).toEqual({ state: 'active' })
    expect(loader.getSnapshot()).toMatchObject({ key, data: result, loading: false, error: null })
    expect(loader.getSnapshot().data).toBe(result)
  })

  it('aborts a previous workspace request and never lets its late reply replace the newer result', async () => {
    const old = deferred<EmployeeTasksReadResponse>()
    const fresh = model(4)
    const read = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(fresh)
    const loader = createEmployeeTasksLoader(read, () => 'A:1')
    const first = loader.load({}, {})
    const oldSignal = read.mock.calls[0][1] as AbortSignal
    const nextKey = {}
    await loader.load({}, nextKey)
    expect(oldSignal.aborted).toBe(true)
    old.resolve(model())
    await first
    expect(loader.getSnapshot()).toMatchObject({ key: nextKey, data: fresh })
  })

  it('clears displayed data synchronously on invalidation, notifying the view', async () => {
    const loader = createEmployeeTasksLoader(vi.fn(async () => model()), () => 'A:1')
    await loader.load({}, {})
    const changed = vi.fn()
    const unsubscribe = loader.subscribe(changed)
    loader.clear()
    expect(loader.getSnapshot()).toMatchObject({ key: null, data: null, loading: false, error: null })
    expect(changed).toHaveBeenCalledOnce()
    unsubscribe()
    loader.clear()
    expect(changed).toHaveBeenCalledOnce()
  })

  it('an invalidated in-flight response cannot restore forbidden data, even if transport ignores cancellation', async () => {
    const answer = deferred<EmployeeTasksReadResponse>()
    const loader = createEmployeeTasksLoader(vi.fn(() => answer.promise), () => 'A:1')
    const pending = loader.load({}, {})
    loader.clear()
    answer.resolve(model())
    await pending
    expect(loader.getSnapshot().data).toBeNull()
  })

  it.each(['A:2', 'B:1'])('discards a reply from an earlier content or session revision (%s)', async nextRevision => {
    let revision = 'A:1'
    const answer = deferred<EmployeeTasksReadResponse>()
    const loader = createEmployeeTasksLoader(vi.fn(() => answer.promise), () => revision)
    const pending = loader.load({}, {})
    revision = nextRevision
    answer.resolve(model())
    await pending
    expect(loader.getSnapshot().data).toBeNull()
  })

  it('clears the old data before refresh, shows failure, and recovers on retry', async () => {
    const failure = new Error('offline')
    const read = vi.fn().mockResolvedValueOnce(model()).mockRejectedValueOnce(failure).mockResolvedValueOnce(model(4))
    const loader = createEmployeeTasksLoader(read, () => 'A:1')
    const key = {}
    await loader.load({}, key)
    const refresh = loader.load({}, key)
    expect(loader.getSnapshot()).toMatchObject({ data: null, loading: true, error: null })
    await refresh
    expect(loader.getSnapshot()).toMatchObject({ data: null, loading: false, error: failure })
    await loader.load({}, key)
    expect(loader.getSnapshot()).toMatchObject({ loading: false, error: null })
    expect(loader.getSnapshot().data?.employees[0].summary.active).toBe(4)
  })

  it('ignores a stale failure after the next request has already succeeded', async () => {
    const old = deferred<EmployeeTasksReadResponse>()
    const fresh = model(4)
    const loader = createEmployeeTasksLoader(vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(fresh), () => 'A:1')
    const first = loader.load({}, {})
    await loader.load({}, {})
    old.reject(new Error('old error'))
    await first
    expect(loader.getSnapshot()).toMatchObject({ data: fresh, error: null })
  })

  it('does not share personal data between mounted consumers', async () => {
    const first = createEmployeeTasksLoader(vi.fn(async () => model()), () => 'A:1')
    const secondRead = vi.fn(async () => model(4))
    const second = createEmployeeTasksLoader(secondRead, () => 'B:1')
    await first.load({}, {})
    expect(second.getSnapshot().data).toBeNull()
    expect(secondRead).not.toHaveBeenCalled()
  })
})
