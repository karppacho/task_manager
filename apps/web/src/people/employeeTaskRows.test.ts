import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmployeeTasksReadResponse, EmployeeTaskState, Task, TasksResponse } from '@task-manager/shared/model'
import { contentReady } from '../personalData'
import { employeeRowsLookup, loadEmployeeTaskRows, searchEmployeeTaskRows } from './employeeTaskRows'
import { employeeTarget } from './employeeNavigation'
import type { Lookup } from '../workspace'

const scope = vi.hoisted(() => ({ generation: 1, session: 'A', removed: new Set<string>() }))
vi.mock('../personalData', () => ({ contentGeneration: () => scope.generation, contentReady: vi.fn(), taskWasRemoved: (id: string) => scope.removed.has(id) }))
vi.mock('../pwa/session', () => ({ sessionRevision: () => scope.session, isCurrentSession: (revision: string) => revision === scope.session }))
vi.mock('../api/http', () => ({ ApiRequestError: class extends Error { constructor(public status: number, public body: unknown) { super(String(status)) } } }))

function task(id: string, extra: Partial<Task> = {}): Task {
  return {
    id, title: `Задача ${id}`, description: '', parentId: null, authorId: 'author', responsibleId: 'employee',
    divisionScope: 'unspecified', divisionId: null, coexecutorIds: [], observerIds: [], status: 'in_progress',
    priority: 'medium', dueDate: '2026-11-20', dueTime: null, startDate: null, requiresDocument: false,
    requireResultComment: false, resultComment: null, lastSubmittedAt: null, cancelled: false,
    createdAt: '2026-11-01T09:00:00Z', updatedAt: '2026-11-01T09:00:00Z', completedAt: null,
    seenAt: null, startedAt: null, declinedAt: null, declineComment: null, attachmentCount: 0,
    checklist: { done: 0, total: 0 }, subtasks: { done: 0, total: 0 }, commentCount: 0, ...extra,
  }
}
function model(ids: Partial<{ assigned: string[]; selfAssigned: string[]; common: string[] }>, state: EmployeeTaskState = 'active'): EmployeeTasksReadResponse {
  const group = { summary: { active: 3, review: 2, done: 10, cancelled: 1, overdue: 1 }, taskIds: { assigned: [], selfAssigned: [], common: [], ...ids } }
  return { state, employees: [{ employeeId: 'employee', ...group, weeklyRating: null }], team: group, personal: { activeTaskIds: [], reviewTaskIds: [] } }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
beforeEach(() => {
  vi.clearAllMocks(); scope.generation = 1; scope.session = 'A'; scope.removed.clear()
  vi.mocked(contentReady).mockResolvedValue(undefined)
})

describe('employee ID hydration', () => {
  it('uses model IDs and their category order, never unrelated workspace tasks or duplicate rows', async () => {
    const known = new Map([
      ['assigned', task('assigned')], ['self', task('self', { authorId: 'employee' })],
      ['common', task('common', { coexecutorIds: ['other'] })], ['hidden', task('hidden')],
    ])
    const load = vi.fn(async (_ids: string[]): Promise<TasksResponse> => ({ tasks: [] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['assigned', 'assigned'], selfAssigned: ['self'], common: ['common'] }), 'employee', known, load)
    expect(load).not.toHaveBeenCalled()
    expect(Object.fromEntries(Object.entries(result.groups).map(([category, tasks]) => [category, tasks.map(task => task.id)]))).toEqual({ assigned: ['assigned'], selfAssigned: ['self'], common: ['common'] })
    expect(result.fetched).toEqual([])
  })

  it('fetches an old completed subtask absent from workspace, retaining its authorized family context', async () => {
    const parent = task('parent', { responsibleId: 'other', status: 'done' })
    const child = task('child', { parentId: 'parent', status: 'done', completedAt: '2025-01-01T00:00:00Z' })
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [parent, child] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['child'] }, 'done'), 'employee', new Map(), load)
    expect(load).toHaveBeenCalledExactlyOnceWith(['child'])
    expect(result.groups.assigned).toEqual([child])
    expect(result.context).toEqual([parent, child])
    expect(result.fetched).toEqual([parent, child])
    const lookup = { tasks: new Map(), subtasksByParent: new Map() } as unknown as Lookup
    const combined = employeeRowsLookup(lookup, result.context)
    expect(combined.tasks.get('parent')).toBe(parent)
    expect(combined.subtasksByParent.get('parent')).toEqual([child])
    expect(lookup.tasks.size).toBe(0)
  })

  it('hydrates 401 missing IDs in 200/200/1 batches, with no request per employee or task', async () => {
    const ids = Array.from({ length: 401 }, (_, index) => `task-${index}`)
    const load = vi.fn(async (batch: string[]) => ({ tasks: batch.map(id => task(id)) }))
    const result = await loadEmployeeTaskRows(model({ assigned: ids }), 'employee', new Map(), load)
    expect(load.mock.calls.map(([ids]) => ids.length)).toEqual([200, 200, 1])
    expect(result.groups.assigned.map(task => task.id)).toEqual(ids)
  })

  it('does not restore a denied ID from an obsolete workspace body or leak it through parent context', async () => {
    const stale = task('denied', { status: 'done', title: 'Stale private title' })
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['denied'] }), 'employee', new Map([['denied', stale]]), load)
    expect(load).toHaveBeenCalledExactlyOnceWith(['denied'])
    expect(result.groups.assigned).toEqual([])
    expect(result.context).toEqual([])
    expect(result.unavailable).toEqual(['denied'])
  })

  it('refreshes a stale known task when the requested state changed instead of hiding the old history', async () => {
    const old = task('task')
    const completed = task('task', { status: 'done', completedAt: '2024-01-01T00:00:00Z' })
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [completed] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['task'] }, 'done'), 'employee', new Map([['task', old]]), load)
    expect(load).toHaveBeenCalledExactlyOnceWith(['task'])
    expect(result.groups.assigned).toEqual([completed])
  })

  it('does not restore a denied parent title when building the lookup for its still-visible child', async () => {
    const parent = task('parent', { status: 'done', title: 'Stale private title' })
    const child = task('child', { parentId: 'parent' })
    const known = new Map([['parent', parent], ['child', child]])
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['parent', 'child'] }), 'employee', known, load)
    expect(load).toHaveBeenCalledExactlyOnceWith(['parent'])
    expect(result.groups.assigned).toEqual([child])
    expect(result.unavailable).toEqual(['parent'])
    expect(result.context).toEqual([child])
    const lookup = { tasks: known, subtasksByParent: new Map([['parent', [child]]]) } as unknown as Lookup
    const sanitized = employeeRowsLookup(lookup, result.context)
    expect([...sanitized.tasks.values()]).toEqual([child])
    expect(sanitized.tasks.has('parent')).toBe(false)
    expect([...sanitized.subtasksByParent]).toEqual([['parent', [child]]])
    expect(lookup.tasks.get('parent')).toBe(parent)
  })

  it.each<{ name: string; extra: Partial<Task> }>([
    { name: 'state', extra: { status: 'done' } },
    { name: 'employee', extra: { responsibleId: 'someone-else' } },
    { name: 'category', extra: { coexecutorIds: ['other'] } },
  ])('does not put a task into an obsolete selection when its $name changed during hydration', async ({ extra }) => {
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [task('changed', extra)] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['changed'] }), 'employee', new Map(), load)
    expect(result.groups.assigned).toEqual([])
    expect(result.groups.common).toEqual([])
    expect(result.unavailable).toEqual(['changed'])
  })

  it('does not query permanently removed task IDs', async () => {
    scope.removed.add('gone')
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['gone'] }), 'employee', new Map([['gone', task('gone')]]), load)
    expect(load).not.toHaveBeenCalled()
    expect(result.groups.assigned).toEqual([])
    expect(result.context).toEqual([])
  })

  it.each(['content', 'session', 'selection'] as const)('discards pending hydration after %s invalidation', async reason => {
    const answer = deferred<TasksResponse>()
    let current = true
    const load = vi.fn((_ids: string[]) => answer.promise)
    const pending = loadEmployeeTaskRows(model({ assigned: ['late'] }), 'employee', new Map(), load, () => current)
    const check = expect(pending).rejects.toMatchObject(reason === 'content' ? { status: 409 } : reason === 'session' ? { status: 401 } : { name: 'AbortError' })
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    if (reason === 'content') scope.generation++
    if (reason === 'session') scope.session = 'B'
    if (reason === 'selection') current = false
    answer.resolve({ tasks: [task('late')] })
    await check
  })

  it('stops before the next batch after access loss, so no partial result is published', async () => {
    const ids = Array.from({ length: 201 }, (_, index) => `task-${index}`)
    const load = vi.fn(async (batch: string[]) => { scope.generation++; return { tasks: batch.map(id => task(id)) } })
    await expect(loadEmployeeTaskRows(model({ assigned: ids }), 'employee', new Map(), load)).rejects.toMatchObject({ status: 409 })
    expect(load).toHaveBeenCalledOnce()
  })

  it('propagates an explicit denied read without falling back to unrelated old data', async () => {
    const denied = Object.assign(new Error('forbidden'), { status: 403 })
    const load = vi.fn(async (_ids: string[]): Promise<TasksResponse> => { throw denied })
    await expect(loadEmployeeTaskRows(model({ assigned: ['denied'] }), 'employee', new Map([['other', task('other')]]), load)).rejects.toBe(denied)
  })

  it('does not perform a read for a different employee absent from the model', async () => {
    const load = vi.fn(async (_ids: string[]) => ({ tasks: [task('private')] }))
    const result = await loadEmployeeTaskRows(model({ assigned: ['private'] }), 'another-employee', new Map(), load)
    expect(load).not.toHaveBeenCalled()
    expect(result.groups.assigned).toEqual([])
  })
})

describe('employee selection and search', () => {
  it('defaults to tasks and active, with explicit review/done/cancelled selections preserved', () => {
    expect(employeeTarget('employee')).toEqual({ employeeId: 'employee', tab: 'tasks', state: 'active', category: null })
    for (const state of ['review', 'done', 'cancelled'] as const) expect(employeeTarget('employee', { state, category: 'common' }).state).toBe(state)
  })
  it('searches only already selected authorized rows, matching words and ё/е', () => {
    const rows = [task('one', { title: 'Обсудить отчёт', description: 'Клиент Север' }), task('two', { title: 'Документы' })]
    expect(searchEmployeeTaskRows(rows, 'ОТЧЕТ север').map(task => task.id)).toEqual(['one'])
    expect(searchEmployeeTaskRows(rows, '   ')).toEqual(rows)
    expect(searchEmployeeTaskRows(rows, 'нет совпадений')).toEqual([])
  })
})
