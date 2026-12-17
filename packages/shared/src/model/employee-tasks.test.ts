import { describe, expect, it } from 'vitest'
import { EmployeeTasksReadInput } from './api'
import { buildEmployeeTasksModel, employeeTaskCategory, employeeTaskExecutorIds } from './employee-tasks'
import { makeTask } from './testing'

const NOW = new Date('2026-11-11T10:00:00Z')
const task = (id: string, extra: Parameters<typeof makeTask>[0] = {}) => makeTask({ id, authorId: 'author', responsibleId: 'employee', coexecutorIds: [], ...extra })

describe('employee execution model', () => {
  it('deduplicates coexecutors and excludes observers from executors and categories', () => {
    const self = task('self', { authorId: 'employee', coexecutorIds: ['employee', 'employee'], observerIds: ['observer'] })
    expect(employeeTaskExecutorIds(self)).toEqual(['employee'])
    expect(employeeTaskCategory(self)).toBe('selfAssigned')
    expect(employeeTaskCategory(task('assigned', { coexecutorIds: ['employee'] }))).toBe('assigned')
    expect(employeeTaskCategory(task('common', { authorId: 'employee', coexecutorIds: ['coexec', 'coexec'] }))).toBe('common')
    const model = buildEmployeeTasksModel([self, self], ['employee', 'employee', 'observer'], 'observer', 'active', NOW)
    expect(model.employees).toHaveLength(2)
    expect(model.employees[0]!.taskIds.selfAssigned).toEqual(['self'])
    expect(model.employees[0]!.summary.active).toBe(1)
    expect(model.employees[1]!.summary.active).toBe(0)
    expect(model.personal.activeTaskIds).toEqual([])
  })

  it('keeps active, review, done and cancelled separate, with full-history summary and active-only overdue', () => {
    const tasks = [task('new'), task('progress', { status: 'in_progress' }), task('review', { status: 'review' }),
      task('old-done', { status: 'done', completedAt: '2020-01-01T00:00:00Z' }), task('cancelled', { status: 'done', cancelled: true })]
    for (const [state, expected] of [['active', ['new', 'progress']], ['review', ['review']], ['done', ['old-done']], ['cancelled', ['cancelled']]] as const) {
      const model = buildEmployeeTasksModel(tasks, ['employee'], 'author', state, NOW)
      expect(model.team.summary).toEqual({ active: 2, review: 1, done: 1, cancelled: 1, overdue: 2 })
      expect(model.team.taskIds.assigned).toEqual(expected)
      expect(model.personal).toEqual({ activeTaskIds: ['new', 'progress'], reviewTaskIds: ['review'] })
    }
  })

  it('counts the team execution union once and retains personal tasks outside the employee slice', () => {
    const tasks = [task('common', { coexecutorIds: ['coexec', 'coexec', 'employee'] }),
      task('authored', { responsibleId: 'outsider' }), task('myself', { authorId: 'author', responsibleId: 'author' }),
      task('review-executed', { authorId: 'other', responsibleId: 'author', status: 'review' }),
      task('review-authored', { responsibleId: 'outsider', status: 'review' })]
    const model = buildEmployeeTasksModel(tasks, ['employee', 'coexec'], 'author', 'done', NOW)
    expect(model.employees.map((row) => row.summary.active)).toEqual([1, 1])
    expect(model.team.summary.active).toBe(1)
    expect(model.team.taskIds).toEqual({ common: [], selfAssigned: [], assigned: [] })
    expect(model.personal.activeTaskIds).toEqual(['common', 'authored', 'myself'])
    expect(model.personal.reviewTaskIds).toEqual(['review-authored'])
  })

  it('supports an empty employee slice without limiting global personal counters', () => {
    const model = buildEmployeeTasksModel([task('authored')], [], 'author', 'active', NOW)
    expect(model.employees).toEqual([])
    expect(model.team.summary.active).toBe(0)
    expect(model.personal.activeTaskIds).toEqual(['authored'])
  })

  it('defaults to active, accepts an omitted batch and rejects unknown states, invalid IDs and oversized slices', () => {
    expect(EmployeeTasksReadInput.parse({})).toEqual({ state: 'active' })
    expect(EmployeeTasksReadInput.parse({ employeeIds: [] }).employeeIds).toEqual([])
    const uuid = 'abcdef00-abcd-4abc-8def-abcdef012345'
    expect(EmployeeTasksReadInput.parse({ employeeIds: [uuid.toUpperCase(), uuid] }).employeeIds).toEqual([uuid, uuid])
    expect(EmployeeTasksReadInput.safeParse({ state: 'open' }).success).toBe(false)
    expect(EmployeeTasksReadInput.safeParse({ employeeIds: ['no-id'] }).success).toBe(false)
    expect(EmployeeTasksReadInput.safeParse({ employeeIds: Array(1001).fill('00000000-0000-4000-8000-000000000001') }).success).toBe(false)
  })
})
