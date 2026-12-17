import { describe, expect, it } from 'vitest'
import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { makeTask } from '../../../../packages/shared/src/model/testing'
import { buildLookup, removeTasks, upsertTasks } from '../workspace'
import { activeTaskCounts } from './activeTaskCounts'
import { personalReviewQueue, searchReviewQueue } from './reviewQueue'

const now = new Date('2026-11-12T12:00:00Z')
const person = (id: string, extra: Partial<UserDto> = {}): UserDto => ({
  id, login: id, firstName: id === 'resp' ? 'Михаил' : id, lastName: id === 'resp' ? 'Орлов' : '',
  role: 'member', managerId: 'owner', jobTitle: '', positionId: null, unitId: null, officeId: null,
  phone: null, email: null, lastLoginAt: null, isAdmin: false, disabled: false, avatarVersion: null,
  divisionScope: 'unspecified', divisionIds: [], headedUnitIds: [], workSchedule: null, ...extra,
})
const me = person('author')
const task = (id: string, extra: Partial<Task> = {}) => makeTask({ id, status: 'review', lastSubmittedAt: now.toISOString(), ...extra })
function context(tasks: Task[], viewer = me, extra: readonly Task[] = []) {
  const workspace: WorkspaceDto = {
    me: viewer, users: [person('owner', { role: 'owner', managerId: null }), viewer, person('resp'), person('other'), person('coex')],
    units: [], positions: [], divisions: [], offices: [], tasks,
  }
  return { workspace, lookup: buildLookup(workspace, now, new Map(extra.map(item => [item.id, item]))) }
}

describe('personal review queue integration', () => {
  it('includes authored subtasks, deduplicates IDs and excludes other authors and active/done tasks', () => {
    const parent = task('parent', { status: 'in_progress', title: 'Открыть офис' })
    const child = task('child', { parentId: parent.id })
    const root = task('root')
    const tasks = [parent, child, root, child, task('other', { authorId: 'other' }), task('done', { status: 'done' })]
    const { lookup } = context(tasks)
    expect(personalReviewQueue(tasks, me, lookup).map(row => [row.task.id, row.parentLabel])).toEqual([
      ['child', 'Подзадача · Открыть офис'], ['root', null],
    ])
  })

  it.each([
    person('owner', { role: 'owner', managerId: null }),
    person('admin', { isAdmin: true }),
  ])('keeps $id queue personal despite access to another author’s review card', viewer => {
    const tasks = [task('mine', { authorId: viewer.id }), task('foreign')]
    const { lookup } = context(tasks, viewer)
    expect(personalReviewQueue(tasks, viewer, lookup).map(row => row.task.id)).toEqual(['mine'])
  })

  it('never hydrates queue rows or parent titles from extra tasks outside the authorized workspace', () => {
    const child = task('child', { parentId: 'hidden-parent' })
    const { lookup } = context([child], me, [task('hidden-parent', { title: 'Скрытый бюджет' }), task('stale-extra')])
    const queue = personalReviewQueue([child], me, lookup)
    expect(queue.map(row => row.task.id)).toEqual(['child'])
    expect(queue[0]!.parentLabel).toBe('Подзадача')
    expect(searchReviewQueue(queue, 'Скрытый бюджет', lookup)).toEqual([])
  })

  it('uses full lookup for demo family visibility and keeps the same personal ID contract', () => {
    const parent = task('parent', { status: 'in_progress', authorId: 'other', title: 'Доступная основная задача' })
    const tasks = [parent, task('child', { parentId: parent.id }), task('foreign', { authorId: 'other' })]
    const { lookup } = context(tasks)
    expect(personalReviewQueue(tasks, me, lookup, true).map(row => [row.task.id, row.parentLabel])).toEqual([
      ['child', 'Подзадача · Доступная основная задача'],
    ])
  })

  it('searches the personal queue across title, responsible and result, with trimmed case-insensitive terms', () => {
    const tasks = [task('contract', { title: 'Согласовать договор', resultComment: 'Смета сверена' }), task('office', { responsibleId: 'other', title: 'Открыть офис' })]
    const { lookup } = context(tasks)
    const queue = personalReviewQueue(tasks, me, lookup)
    expect(searchReviewQueue(queue, '  ОРЛОВ   смета ', lookup).map(row => row.task.id)).toEqual(['contract'])
    expect(searchReviewQueue(queue, '   ', lookup)).toHaveLength(2)
    expect(searchReviewQueue(queue, 'нет совпадений', lookup)).toEqual([])
    expect(searchReviewQueue([], 'договор', lookup)).toEqual([])
  })

  it('follows workspace live replacement/removal without independent queue state and keeps review out of active counters', () => {
    const original = task('live', { status: 'in_progress' })
    let { workspace } = context([original])
    const snapshot = () => {
      const lookup = buildLookup(workspace, now)
      return [personalReviewQueue(workspace.tasks, me, lookup).length,
        activeTaskCounts(workspace.tasks.map(task => ({ task, unit: null })), []).taskCount]
    }
    expect(snapshot()).toEqual([0, 1])
    workspace = upsertTasks(workspace, [{ ...original, status: 'review' }])
    expect(snapshot()).toEqual([1, 0])
    workspace = upsertTasks(workspace, [{ ...original, status: 'done' }])
    expect(snapshot()).toEqual([0, 0])
    workspace = upsertTasks(workspace, [original])
    expect(snapshot()).toEqual([0, 1])
    workspace = upsertTasks(workspace, [{ ...original, status: 'review' }])
    workspace = removeTasks(workspace, [original.id])
    expect(snapshot()).toEqual([0, 0])
  })
})
