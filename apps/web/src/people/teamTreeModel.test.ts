import { describe, expect, it } from 'vitest'
import { buildEmployeeTasksModel, buildTreeRows, type EmployeeTasksReadResponse, type EmployeeTaskState, type Task, type UserDto } from '@task-manager/shared/model'
import { chooseTeamTreeLayout, defaultTeamTreeView, projectTeamTree, scopedTeamTasks, teamBranchRows, toggleTeamBranch, type TeamTreeLayout, type TeamTreeViewState } from './teamTreeModel'

function person(id: string, managerId: string | null = 'root', extra: Partial<UserDto> = {}): UserDto {
  return { id, managerId, login: id, firstName: id, lastName: '', role: id === 'root' ? 'owner' : 'member',
    jobTitle: '', positionId: null, unitId: null, divisionScope: 'unspecified', divisionIds: [], headedUnitIds: [], officeId: null,
    phone: null, email: null, lastLoginAt: null, isAdmin: false, disabled: false, avatarVersion: null, workSchedule: null, ...extra }
}
const view: TeamTreeViewState = { state: 'active', query: '', collapsedIds: [], showDisabled: false }
function task(id: string, extra: Partial<Task> = {}): Task {
  return { id, title: id, description: '', parentId: null, authorId: 'root', responsibleId: 'a', coexecutorIds: [], observerIds: [],
    divisionScope: 'unspecified', divisionId: null, status: 'in_progress', priority: 'medium', dueDate: '2026-11-20', dueTime: null,
    startDate: null, requiresDocument: false, requireResultComment: false, resultComment: null, lastSubmittedAt: null, cancelled: false,
    createdAt: '2026-11-01T09:00:00Z', updatedAt: '2026-11-01T09:00:00Z', completedAt: null, seenAt: null, startedAt: null,
    declinedAt: null, declineComment: null, attachmentCount: 0, checklist: { done: 0, total: 0 }, subtasks: { done: 0, total: 0 }, commentCount: 0, ...extra }
}
function model(tasks: Task[], people: UserDto[], state: EmployeeTaskState = 'active'): EmployeeTasksReadResponse {
  const data = buildEmployeeTasksModel(tasks, people.map(person => person.id), 'root', state, new Date('2026-11-12T09:00:00Z'))
  return { ...data, employees: data.employees.map(employee => ({ ...employee, weeklyRating: null })) }
}
const fixture = () => [person('root', null), ...['a', 'b', 'c', 'd'].map(id => person(id)),
  person('a1', 'a'), person('a2', 'a'), person('a3', 'a'), person('b1', 'b'), person('deep', 'a1')]

describe('component width adaptation without scrollbar feedback', () => {
  it('settles through collapse/expand scrollbar cycles at both breakpoints', () => {
    for (const [initial, narrow, wide, expected] of [['compact', 900, 915, 'mobile'], ['desktop', 1280, 1295, 'compact']] as const) {
      let layout: TeamTreeLayout = initial
      const transitions: TeamTreeLayout[] = []
      for (let cycle = 0; cycle < 40; cycle++) for (const width of [narrow, wide]) {
        const next = chooseTeamTreeLayout(layout, width, 15)
        if (next !== layout) transitions.push(next)
        layout = next
      }
      expect(transitions).toEqual([expected])
    }
  })

  it('uses the observed scrollbar gutter as a minimum margin and exits only beyond it', () => {
    expect(chooseTeamTreeLayout('mobile', 924, 15)).toBe('mobile')
    expect(chooseTeamTreeLayout('mobile', 925, 15)).toBe('compact')
    expect(chooseTeamTreeLayout('compact', 1304, 15)).toBe('compact')
    expect(chooseTeamTreeLayout('compact', 1305, 15)).toBe('desktop')
    expect(chooseTeamTreeLayout('mobile', 932, 32)).toBe('mobile')
    expect(chooseTeamTreeLayout('mobile', 933, 32)).toBe('compact')
    expect(chooseTeamTreeLayout('compact', 1312, 32)).toBe('compact')
    expect(chooseTeamTreeLayout('compact', 1313, 32)).toBe('desktop')
  })

  it('preserves the full desktop/phone views and handles direct large resizes in both directions', () => {
    expect(chooseTeamTreeLayout(null, 1320)).toBe('desktop')
    expect(chooseTeamTreeLayout(null, 1000)).toBe('compact')
    expect(chooseTeamTreeLayout(null, 390)).toBe('mobile')
    expect(chooseTeamTreeLayout('mobile', 1320, 15)).toBe('desktop')
    expect(chooseTeamTreeLayout('desktop', 600, 15)).toBe('mobile')
    expect(chooseTeamTreeLayout('desktop', 1000, 15)).toBe('compact')
  })
})

describe('team tree scope and authoritative task ID unions', () => {
  it('counts a common task on three cards and once in the scoped union, excluding observers and hidden disabled users', () => {
    const people = [person('root', null), person('a'), person('b'), person('c'), person('disabled', 'root', { disabled: true })]
    const shared = task('common', { responsibleId: 'a', coexecutorIds: ['b', 'c', 'a'], observerIds: ['root'] })
    const data = model([shared, task('assigned'), task('self', { authorId: 'b', responsibleId: 'b' }), task('disabled-only', { responsibleId: 'disabled' })], people)
    const tree = projectTeamTree(people, view)
    const result = scopedTeamTasks(data, tree.scopeIds)
    expect(data.employees.filter(employee => employee.taskIds.common.includes('common')).map(employee => employee.employeeId)).toEqual(['a', 'b', 'c'])
    expect(result.total).toEqual(new Set(['common', 'assigned', 'self']))
    expect(result.ids.common.size).toBe(1)
    expect(result.ids.assigned).toEqual(new Set(['assigned']))
    expect(result.ids.selfAssigned).toEqual(new Set(['self']))
    const shown = projectTeamTree(people, { ...view, showDisabled: true })
    expect(scopedTeamTasks(data, shown.scopeIds).total.size).toBe(4)
  })

  it('aggregates the full selected division, preserving managers only as context and ignoring search/collapse', () => {
    const people = [person('root', null), person('a', 'root', { divisionScope: 'selected', divisionIds: ['division'] }), person('b')]
    const data = model([task('a-task'), task('root-task', { responsibleId: 'root' }), task('b-task', { responsibleId: 'b' })], people)
    const tree = projectTeamTree(people, { ...view, query: 'a', collapsedIds: ['root'] }, 'division')
    expect(tree.roots).toEqual(['root'])
    expect(tree.scopeIds).toEqual(new Set(['a']))
    expect(scopedTeamTasks(data, tree.scopeIds).total).toEqual(new Set(['a-task']))
    const noneFound = projectTeamTree(people, { ...view, query: 'missing' }, 'division')
    expect(noneFound.rows).toEqual([])
    expect(scopedTeamTasks(data, noneFound.scopeIds).total).toEqual(new Set(['a-task']))
  })

  it('uses only IDs for the requested state and reports a missing employee instead of inventing zeros', () => {
    const people = [person('root', null), person('a')]
    const tasks = [task('active'), task('review', { status: 'review' }), task('old', { status: 'done' }), task('cancelled', { status: 'done', cancelled: true })]
    for (const [state, expected] of [['active', 'active'], ['review', 'review'], ['done', 'old'], ['cancelled', 'cancelled']] as const) {
      expect(scopedTeamTasks(model(tasks, people, state), new Set(['a'])).total).toEqual(new Set([expected]))
    }
    expect(scopedTeamTasks(model([], people), new Set(['missing'])).complete).toBe(false)
    expect(scopedTeamTasks(model([], people), new Set(['a'])).complete).toBe(true)
  })
})

describe('team hierarchy and restored view state', () => {
  it('defaults to expanded roots and the first foldable report, without fixture IDs', () => {
    const people = fixture()
    const initial = defaultTeamTreeView(people)
    expect(initial).toMatchObject({ state: 'active', query: '', showDisabled: false })
    const rows = projectTeamTree(people, initial).rows
    expect(rows.map(row => row.id)).toEqual(['root', 'a', 'a1', 'a2', 'a3', 'b', 'c', 'd'])
    expect(initial.collapsedIds).toEqual(['a1', 'b'])
  })

  it('temporarily expands search ancestors and restores the exact collapsed selection after clearing it', () => {
    const people = fixture()
    const saved: TeamTreeViewState = { state: 'cancelled', query: '', collapsedIds: ['root', 'a', 'a1'], showDisabled: true }
    const searching = { ...saved, query: 'deep' }
    expect(projectTeamTree(people, searching).rows.map(row => row.id)).toEqual(['root', 'a', 'a1', 'deep'])
    expect(toggleTeamBranch(searching, 'a')).toBe(searching)
    expect(projectTeamTree(people, { ...searching, query: '' }).rows.map(row => row.id)).toEqual(['root'])
    expect(saved.collapsedIds).toEqual(['root', 'a', 'a1'])
    expect(toggleTeamBranch(saved, 'root')).toEqual({ ...saved, collapsedIds: ['a', 'a1'] })
  })

  it('retains shared repairs for cycles, missing managers and hidden disabled intermediates', () => {
    const people = [person('root', null), person('a', 'b'), person('b', 'a'), person('missing', 'unknown'),
      person('disabled', 'root', { disabled: true }), person('child', 'disabled')]
    const tree = projectTeamTree(people, view)
    expect(tree.rows).toEqual(buildTreeRows(people))
    expect(new Set(tree.rows.map(row => row.id)).size).toBe(people.length - 1)
    expect(tree.parents.get('child')).toBe('root')
    expect(tree.parents.get('missing')).toBe('root')
    for (const row of tree.rows) expect(tree.parents.get(row.id)).not.toBe(row.id)
  })

  it('handles broad roots with permanent rows of at most four slots independently of expansion', () => {
    const people = [person('root', null), ...Array.from({ length: 11 }, (_, i) => person(`manager${i}`)), person('leaf', 'manager0')]
    const open = projectTeamTree(people, view)
    const closed = projectTeamTree(people, { ...view, collapsedIds: ['root'] })
    const slots = teamBranchRows(open.children.get('root')!)
    expect(slots.map(row => row.length)).toEqual([4, 4, 3])
    expect(teamBranchRows(closed.children.get('root')!)).toEqual(slots)
    expect(slots.flat()).toHaveLength(11)
    expect(closed.rows).toHaveLength(1)
  })

  it('keeps multiple root trees and deep branches exactly once, including search ancestors', () => {
    const people = [person('first', null), person('second', null), ...Array.from({ length: 6 }, (_, i) => person(`level${i}`, i ? `level${i - 1}` : 'first'))]
    const tree = projectTeamTree(people, view)
    expect(tree.roots).toEqual(['first', 'second'])
    expect(tree.rows).toHaveLength(8)
    expect(tree.rows.find(row => row.id === 'level5')?.depth).toBe(6)
    const found = projectTeamTree(people, { ...view, query: 'level5', collapsedIds: ['first'] })
    expect(found.rows.map(row => row.id)).toEqual(['first', 'level0', 'level1', 'level2', 'level3', 'level4', 'level5'])
    expect(found.search?.found).toEqual(new Set(['level5']))
    expect(projectTeamTree([], defaultTeamTreeView([])).rows).toEqual([])
  })
})
