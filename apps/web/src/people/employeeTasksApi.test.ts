import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { EmployeeTasksReadResponse } from '@task-manager/shared/model'
import { request } from '../api/http'
import { contentReady } from '../personalData'
import { readEmployeeTasks } from './employeeTasksApi'

const scope = vi.hoisted(() => ({ generation: 1, session: 'A', admitted: true }))
vi.mock('../personalData', () => ({ contentGeneration: () => scope.generation, contentReady: vi.fn() }))
vi.mock('../pwa/session', () => ({ sessionRevision: () => scope.session, isCurrentSession: (revision: string) => scope.admitted && revision === scope.session }))
vi.mock('../api/http', () => ({
  request: vi.fn(),
  ApiRequestError: class extends Error { constructor(public status: number, public body: unknown) { super(String(status)) } },
}))

const response: EmployeeTasksReadResponse = {
  state: 'active', employees: [],
  team: { summary: { active: 0, review: 0, done: 0, cancelled: 0, overdue: 0 }, taskIds: { assigned: [], selfAssigned: [], common: [] } },
  personal: { activeTaskIds: [], reviewTaskIds: [] },
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
beforeEach(() => {
  vi.clearAllMocks()
  scope.generation = 1; scope.session = 'A'; scope.admitted = true
  vi.mocked(contentReady).mockResolvedValue(undefined)
  vi.mocked(request).mockResolvedValue(response)
})

describe('employee task content read', () => {
  it('waits for the content purge then reads all employees in one POST, with the abort signal', async () => {
    const purge = deferred<void>()
    vi.mocked(contentReady).mockReturnValue(purge.promise)
    const controller = new AbortController()
    const pending = readEmployeeTasks({}, controller.signal)
    expect(request).not.toHaveBeenCalled()
    purge.resolve()
    expect(await pending).toBe(response)
    expect(request).toHaveBeenCalledExactlyOnceWith('POST', '/employee-tasks/read', { state: 'active' }, { signal: controller.signal })
  })

  it('uses the shared input contract for batched employee IDs and state', async () => {
    const ids = ['AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']
    await readEmployeeTasks({ employeeIds: ids, state: 'done' })
    expect(request).toHaveBeenCalledExactlyOnceWith('POST', '/employee-tasks/read', { employeeIds: ids.map(id => id.toLowerCase()), state: 'done' }, { signal: undefined })
  })

  it('fails closed when content purge fails, without starting a POST', async () => {
    const failure = new Error('purge failed')
    vi.mocked(contentReady).mockRejectedValue(failure)
    await expect(readEmployeeTasks()).rejects.toBe(failure)
    expect(request).not.toHaveBeenCalled()
  })

  it('does not start an old read when content changed while awaiting the purge', async () => {
    const purge = deferred<void>()
    vi.mocked(contentReady).mockReturnValue(purge.promise)
    const pending = readEmployeeTasks()
    const check = expect(pending).rejects.toMatchObject({ status: 409 })
    scope.generation++
    purge.resolve()
    await check
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects a delayed same-session reply after access revocation', async () => {
    const answer = deferred<EmployeeTasksReadResponse>()
    vi.mocked(request).mockReturnValue(answer.promise)
    const pending = readEmployeeTasks()
    const check = expect(pending).rejects.toMatchObject({ status: 409 })
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    scope.generation++
    answer.resolve(response)
    await check
  })

  it.each(['switch', 'ended'] as const)('rejects an old reply after the session is %s', async kind => {
    const answer = deferred<EmployeeTasksReadResponse>()
    vi.mocked(request).mockReturnValue(answer.promise)
    const pending = readEmployeeTasks()
    const check = expect(pending).rejects.toMatchObject({ status: 401 })
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    if (kind === 'switch') scope.session = 'B'; else scope.admitted = false
    answer.resolve(response)
    await check
  })

  it('does not start an aborted read', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(readEmployeeTasks({}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(request).not.toHaveBeenCalled()
  })
})
