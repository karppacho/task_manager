import type { Task, UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { ACTION_MIX, addDays, chooseAction, expectedEventKey, type ActionKind } from './actions'
import { createRng } from './rng'

// Owner o; directors d1, d2; manager m1 under d1; employees e1, e2 under m1, e3 under d2.
const user = (id: string, managerId: string | null, extra: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName: id,
  lastName: 'Тестов',
  role: id === 'o' ? 'owner' : 'member',
  managerId,
  jobTitle: '',
  positionId: null,
  unitId: null,
  officeId: null,
  phone: null,
  email: null,
  lastLoginAt: null,
  isAdmin: id === 'o',
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...extra,
})
const USERS = [user('o', null), user('d1', 'o'), user('d2', 'o'), user('m1', 'd1'), user('e1', 'm1'), user('e2', 'm1'), user('e3', 'd2'), user('gone', 'm1', { disabled: true })]

let counter = 0
const task = (extra: Partial<Task>): Task => ({
  id: `t${(counter += 1)}`,
  parentId: null,
  title: 'Задача',
  description: '',
  authorId: 'm1',
  responsibleId: 'e1',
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
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-01T09:00:00.000Z',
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

const workspace = (me: string, tasks: Task[]): WorkspaceDto => ({
  me: USERS.find((u) => u.id === me)!,
  users: USERS,
  positions: [], divisions: [],
  units: [],
  offices: [],
  tasks,
})

const TODAY = '2026-11-03'
const draw = (kind: ActionKind, ws: WorkspaceDto, seed = 1) => chooseAction(kind, ws, createRng(seed), TODAY)
/** The kind many times, with different seeds: what it can pick. */
const many = (kind: ActionKind, ws: WorkspaceDto) => Array.from({ length: 60 }, (_, seed) => draw(kind, ws, seed + 1))

describe('a message', () => {
  it('goes to the chat of an open task of the list, with a text', () => {
    const open = task({ id: 'open' })
    const done = task({ id: 'done', status: 'done', completedAt: '2026-11-02T09:00:00.000Z' })
    const action = draw('message', workspace('e1', [open, done]))
    expect(action).toMatchObject({ kind: 'message', method: 'POST', path: '/api/chats/open/messages', taskId: 'open' })
    expect(typeof action!.json.body).toBe('string')
    expect((action!.json.body as string).length).toBeGreaterThan(5)
  })

  it('has nowhere to go with no open task', () => {
    expect(draw('message', workspace('e1', [task({ status: 'done', completedAt: '2026-11-02T09:00:00.000Z' })]))).toBeNull()
    expect(draw('message', workspace('e1', []))).toBeNull()
  })
})

describe('an edit', () => {
  it('is of a task of the author (or of any task for the owner), never of a done one', () => {
    const mine = task({ id: 'mine', authorId: 'e1', responsibleId: 'e2' })
    const theirs = task({ id: 'theirs', authorId: 'e2', responsibleId: 'e1' })
    const done = task({ id: 'done', authorId: 'e1', status: 'done', completedAt: '2026-11-02T09:00:00.000Z' })
    for (const action of many('edit', workspace('e1', [mine, theirs, done]))) {
      expect(action).toMatchObject({ method: 'PATCH', path: '/api/tasks/mine', taskId: 'mine' })
    }
    const ownerEdits = new Set(many('edit', workspace('o', [mine, theirs, done])).map((action) => action!.taskId))
    expect(ownerEdits).toEqual(new Set(['mine', 'theirs']))
  })

  it('changes the deadline to a day ahead, or the description', () => {
    const kinds = new Set<string>()
    for (const action of many('edit', workspace('m1', [task({ authorId: 'm1' })]))) {
      const keys = Object.keys(action!.json)
      expect(keys).toHaveLength(1)
      kinds.add(keys[0]!)
      if (keys[0] === 'dueDate') {
        expect(action!.json.dueDate as string > TODAY).toBe(true)
        expect(action!.json.dueDate as string <= addDays(TODAY, 14)).toBe(true)
      }
    }
    expect(kinds).toEqual(new Set(['dueDate', 'description']))
  })

  it('has nothing to edit when the person authored nothing open', () => {
    expect(draw('edit', workspace('e2', [task({ authorId: 'm1', responsibleId: 'e2' })]))).toBeNull()
  })
})

describe('a completion', () => {
  it('is of a task the person drives: the author, the owner, or the responsible who has not declined', () => {
    const asResponsible = task({ id: 'resp', authorId: 'm1', responsibleId: 'e1' })
    const declined = task({ id: 'declined', authorId: 'm1', responsibleId: 'e1', status: 'new', declinedAt: '2026-11-02T09:00:00.000Z', declineComment: 'нет' })
    const strangers = task({ id: 'strangers', authorId: 'e2', responsibleId: 'e3' })
    const picked = new Set(many('complete', workspace('e1', [asResponsible, declined, strangers])).map((action) => action?.taskId))
    expect(picked).toEqual(new Set(['resp']))
    const ownerPicks = new Set(many('complete', workspace('o', [asResponsible, strangers])).map((action) => action?.taskId))
    expect(ownerPicks).toEqual(new Set(['resp', 'strangers']))
  })

  it('leaves out tasks with an open subtask and tasks that still owe a document', () => {
    const withOpenSubtask = task({ id: 'busy', authorId: 'e1', subtasks: { done: 1, total: 2 } })
    const withDoneSubtasks = task({ id: 'ready', authorId: 'e1', subtasks: { done: 2, total: 2 } })
    const owesDocument = task({ id: 'owes', authorId: 'e1', requiresDocument: true, attachmentCount: 0 })
    const hasDocument = task({ id: 'has', authorId: 'e1', requiresDocument: true, attachmentCount: 1 })
    const picked = new Set(many('complete', workspace('e1', [withOpenSubtask, withDoneSubtasks, owesDocument, hasDocument])).map((a) => a?.taskId))
    expect(picked).toEqual(new Set(['ready', 'has']))
    expect(draw('complete', workspace('e1', [withOpenSubtask, owesDocument]))).toBeNull()
  })

  it('moves the task to done through the transition route', () => {
    expect(draw('complete', workspace('e1', [task({ id: 'x', authorId: 'e1' })]))).toMatchObject({
      method: 'POST',
      path: '/api/tasks/x/transition',
      json: { to: 'done' },
    })
  })
})

describe('a new task', () => {
  it('is given to oneself or to someone on the level or lower — never up, never to the disabled (canAssign)', () => {
    const responsibles = new Set(many('create', workspace('m1', [])).map((action) => action!.json.responsibleId))
    // m1 is on level 2: below are e1, e2; peers on the same level or lower in other branches: e3. Not o, d1, d2, not the disabled one.
    expect([...responsibles].every((id) => ['m1', 'e1', 'e2', 'e3'].includes(id as string))).toBe(true)
    expect(responsibles.has('e1') || responsibles.has('e2')).toBe(true)
    expect(responsibles.has('gone')).toBe(false)
  })

  it('lets an employee give a task to themselves and to employees of their own level only (e3 is a level above)', () => {
    const responsibles = new Set(many('create', workspace('e1', [])).map((action) => action!.json.responsibleId))
    for (const id of responsibles) expect(['e1', 'e2']).toContain(id)
  })

  it('has a title, a description and a deadline ahead, for the usual route', () => {
    const action = draw('create', workspace('d1', []))!
    expect(action).toMatchObject({ method: 'POST', path: '/api/tasks', taskId: null })
    expect((action.json.title as string).length).toBeGreaterThan(5)
    expect(action.json.priority).toBe('medium')
    expect(action.json.dueDate as string > TODAY).toBe(true)
  })
})

describe('the mix', () => {
  it('adds up to one and names every kind once', () => {
    expect(ACTION_MIX.reduce((total, [, weight]) => total + weight, 0)).toBeCloseTo(1)
    expect(new Set(ACTION_MIX.map(([kind]) => kind)).size).toBe(4)
  })
})

describe('the event an action calls', () => {
  it('is the new message for a message, the task for the rest (a new one by its id in the answer)', () => {
    const message = draw('message', workspace('e1', [task({ id: 'open' })]))!
    expect(expectedEventKey(message, { id: 'm-1' })).toBe('message.created:m-1')
    expect(expectedEventKey(message, null)).toBeNull()
    const edit = draw('edit', workspace('m1', [task({ id: 'open', authorId: 'm1' })]))!
    expect(expectedEventKey(edit, null)).toBe('task.changed:open')
    const created = draw('create', workspace('m1', []))!
    expect(expectedEventKey(created, { id: 'new-task' })).toBe('task.changed:new-task')
    expect(expectedEventKey(created, null)).toBeNull()
  })
})

describe('dates', () => {
  it('adds days across month and year ends', () => {
    expect(addDays('2026-11-03', 14)).toBe('2026-11-17')
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02')
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28')
  })
})
