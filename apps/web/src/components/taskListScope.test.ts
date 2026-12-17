import { describe, expect, it } from 'vitest'
import { ADMIN_RIGHT_KEYS, type Task, type UserDto, type WorkspaceDto } from '@task-manager/shared/model'
import { makeTask } from '../../../../packages/shared/src/model/testing'
import { buildLookup, canViewerSee } from '../workspace'
import { matchesTaskListScope } from './taskListScope'
import { inTaskScope } from './navigationTasks'
import { personalReviewQueue } from './reviewQueue'
import { activeTaskCounts } from './activeTaskCounts'

const now = new Date('2026-11-13T10:00:00Z')
const person = (id: string, extra: Partial<UserDto> = {}): UserDto => ({
  id, login: id, firstName: id, lastName: '', role: 'member', managerId: 'owner',
  jobTitle: '', positionId: null, unitId: null, officeId: null, phone: null, email: null,
  lastLoginAt: null, isAdmin: false, disabled: false, avatarVersion: null,
  divisionScope: 'unspecified', divisionIds: [], headedUnitIds: [], workSchedule: null, ...extra,
})
const admin = person('admin', { isAdmin: true, rights: [...ADMIN_RIGHT_KEYS] })
const ordinary = { ...admin, isAdmin: false, rights: [] }
const owner = person('owner', { role: 'owner', managerId: null, isAdmin: true, rights: [...ADMIN_RIGHT_KEYS] })
const task = (id: string, extra: Partial<Task> = {}) => makeTask({
  id, authorId: 'outside', responsibleId: 'outside', status: 'in_progress', ...extra,
})
function context(tasks: Task[], viewer = admin) {
  const workspace: WorkspaceDto = {
    me: viewer, users: [owner, viewer, person('report', { managerId: 'admin' }),
      person('nested-report', { managerId: 'report' }), person('outside')],
    units: [], positions: [], divisions: [], offices: [], tasks,
  }
  return buildLookup(workspace, now)
}

describe('administrator personal task-list scope', () => {
  it('matches ordinary participation and branch visibility despite the full effective admin rights', () => {
    const tasks = [task('authored', { authorId: 'admin' }), task('responsible', { responsibleId: 'admin' }),
      task('coexecutor', { coexecutorIds: ['admin'] }), task('report', { responsibleId: 'report' }),
      task('nested-report', { authorId: 'nested-report' }), task('observed', { observerIds: ['admin'] }),
      task('foreign'), task('report-observation', { observerIds: ['report'] })]
    const lookup = context(tasks)
    const expected = tasks.filter(row => canViewerSee(ordinary, row, lookup)).map(row => row.id)
    expect(tasks.filter(row => matchesTaskListScope(admin, row, lookup)).map(row => row.id)).toEqual(expected)
    expect(expected).toEqual(['authored', 'responsible', 'coexecutor', 'report', 'nested-report', 'observed'])
    // Full task authorization remains available to Overview and direct task cards.
    expect(canViewerSee(admin, tasks.find(row => row.id === 'foreign')!, lookup)).toBe(true)
    expect(admin.rights).toEqual(ADMIN_RIGHT_KEYS)
    expect(admin.isAdmin).toBe(true)
  })

  it('uses parent/child participation context without propagating observation through a family', () => {
    const tasks = [task('foreign-parent'), task('participating-child', { parentId: 'foreign-parent', responsibleId: 'report' }),
      task('foreign-sibling', { parentId: 'foreign-parent' }), task('own-parent', { authorId: 'admin' }),
      task('own-parent-child', { parentId: 'own-parent' }), task('observed-parent', { observerIds: ['admin'] }),
      task('observer-child', { parentId: 'observed-parent' }), task('observer-parent'),
      task('observed-child', { parentId: 'observer-parent', observerIds: ['admin'] })]
    const lookup = context(tasks)
    expect(tasks.filter(row => matchesTaskListScope(admin, row, lookup)).map(row => row.id)).toEqual([
      'foreign-parent', 'participating-child', 'own-parent', 'own-parent-child', 'observed-parent', 'observed-child',
    ])
  })

  it.each(['done', 'review', 'in_progress'] as const)('also narrows %s rows from an authorized history page', status => {
    const tasks = [task('foreign', { status }), task('own', { status, authorId: 'admin' }),
      task('subordinate', { status, responsibleId: 'report' }), task('observed', { status, observerIds: ['admin'] })]
    const lookup = context(tasks)
    expect(tasks.filter(row => matchesTaskListScope(admin, row, lookup)).map(row => row.id)).toEqual(['own', 'subordinate', 'observed'])
  })

  it('keeps the owner and separately delegated non-admin visibility unchanged', () => {
    const foreign = task('foreign')
    for (const viewer of [owner, person('delegate', { rights: ['see_all_tasks'] }), person('ordinary')]) {
      // This predicate only narrows server-authorized rows; it never grants task access itself.
      expect(matchesTaskListScope(viewer, foreign, context([foreign], viewer))).toBe(true)
    }
    expect(canViewerSee(person('ordinary'), foreign, context([foreign]))).toBe(false)
  })

  it('keeps personal My/review slices and makes active counters follow the narrowed task list', () => {
    const tasks = [task('self', { authorId: 'admin', responsibleId: 'admin' }), task('assigned', { responsibleId: 'admin' }),
      task('foreign'), task('own-review', { authorId: 'admin', status: 'review' }),
      task('foreign-review', { status: 'review' }), task('done', { authorId: 'admin', status: 'done' })]
    const lookup = context(tasks)
    const listed = tasks.filter(row => matchesTaskListScope(admin, row, lookup))
    expect(listed.filter(row => inTaskScope(row, admin.id, 'my')).map(row => row.id)).toEqual(['self'])
    expect(personalReviewQueue(tasks, admin, lookup).map(row => row.task.id)).toEqual(['own-review'])
    expect(activeTaskCounts(listed.map(row => ({ task: row, unit: null })), []).taskCount).toBe(2)
  })
})
