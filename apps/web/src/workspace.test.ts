import { describe, expect, it } from 'vitest'
import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { buildLookup, removeTasks, upsertTasks } from './workspace'

const task = (id: string, extra: Partial<Task> = {}): Task => ({
  id,
  parentId: null,
  title: `Задача ${id}`,
  description: '',
  authorId: 'owner',
  responsibleId: 'anna',
  divisionScope: 'unspecified',
  divisionId: null,
  coexecutorIds: [],
  observerIds: [],
  status: 'in_progress',
  priority: 'medium',
  dueDate: '2026-11-10',
  dueTime: null,
  startDate: null,
  requiresDocument: false,
  requireResultComment: false,
  resultComment: null,
  lastSubmittedAt: null,
  cancelled: false,
  createdAt: '2026-10-20T09:00:00.000Z',
  updatedAt: '2026-10-20T09:00:00.000Z',
  completedAt: null,
  seenAt: null,
  startedAt: null,
  declinedAt: null,
  declineComment: null,
  attachmentCount: 0,
  checklist: { done: 0, total: 0 },
  subtasks: { done: 0, total: 0 },
  commentCount: 0,
  ...extra,
})

const person = (id: string, extra: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName: id,
  lastName: '',
  role: 'member',
  managerId: 'owner',
  jobTitle: '',
  positionId: null,
  unitId: null,
  officeId: null,
  phone: null,
  email: null,
  lastLoginAt: null,
  isAdmin: false,
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...extra,
})

const owner = person('owner', { role: 'owner', managerId: null, isAdmin: true })

function workspace(over: Partial<WorkspaceDto> = {}): WorkspaceDto {
  return {
    me: person('anna', { rights: ['invite', 'edit_profile'] }),
    // The directory lists the viewer too, without the rights that only `me` carries.
    users: [owner, person('anna'), person('boris')],
    positions: [], divisions: [],
    units: [{ id: 'u1', name: 'Дизайн', divisionScope: 'all', divisionIds: [], headUserId: null }],
    offices: [{ id: 'o1', name: 'Склад', address: null, divisionIds: [] }],
    tasks: [],
    ...over,
  }
}

describe('buildLookup', () => {
  it('keeps the viewer’s own copy, with its rights, over the one in the directory', () => {
    const lookup = buildLookup(workspace(), new Date('2026-10-29T12:00:00Z'))
    expect(lookup.users.get('anna')?.rights).toEqual(['invite', 'edit_profile'])
    expect(lookup.users.get('boris')?.rights).toBeUndefined()
    expect(lookup.users.size).toBe(3)
  })

  it('adds the viewer when the directory lacks them', () => {
    const lookup = buildLookup(workspace({ users: [owner, person('boris')] }), new Date('2026-10-29T12:00:00Z'))
    expect(lookup.users.get('anna')?.rights).toEqual(['invite', 'edit_profile'])
    expect(lookup.org.has('anna')).toBe(true)
  })

  it('maps the offices, and copes with a workspace cached before they existed', () => {
    const now = new Date('2026-10-29T12:00:00Z')
    expect(buildLookup(workspace(), now).offices.get('o1')?.name).toBe('Склад')
    const old = workspace() as Partial<WorkspaceDto>
    delete old.offices
    expect(buildLookup(old as WorkspaceDto, now).offices.size).toBe(0)
  })

  it('finds the extra tasks too, the workspace copy winning, and their subtasks under them', () => {
    const now = new Date('2026-10-29T12:00:00Z')
    const fresh = task('t1', { title: 'из списка' })
    const old = task('t9', { status: 'done', completedAt: '2026-01-10T10:00:00.000Z' })
    const oldSub = task('t9s', { parentId: 't9' })
    const extra = new Map([
      ['t1', task('t1', { title: 'старая копия' })],
      ['t9', old],
      ['t9s', oldSub],
    ])
    const lookup = buildLookup(workspace({ tasks: [fresh] }), now, extra)
    expect(lookup.tasks.get('t1')?.title).toBe('из списка')
    expect(lookup.tasks.get('t9')).toBe(old)
    expect(lookup.subtasksByParent.get('t9')).toEqual([oldSub])
    // Without extra tasks the lookup is what it was.
    expect([...buildLookup(workspace({ tasks: [fresh] }), now).tasks.keys()]).toEqual(['t1'])
  })
})

describe('upsertTasks and removeTasks', () => {
  const base = workspace({ tasks: [task('a'), task('b')] })

  it('replaces a task in place and adds a new one at the end', () => {
    const next = upsertTasks(base, [task('b', { title: 'новое' }), task('c')])
    expect(next.tasks.map((t) => [t.id, t.title])).toEqual([
      ['a', 'Задача a'],
      ['b', 'новое'],
      ['c', 'Задача c'],
    ])
    expect(base.tasks.map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('gives back the same workspace when nothing changes', () => {
    expect(upsertTasks(base, [])).toBe(base)
    expect(removeTasks(base, ['zzz'])).toBe(base)
  })

  it('drops the given tasks', () => {
    expect(removeTasks(base, ['a']).tasks.map((t) => t.id)).toEqual(['b'])
  })
})
