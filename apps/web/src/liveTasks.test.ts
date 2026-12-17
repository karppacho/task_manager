import { describe, expect, it } from 'vitest'
import type { MessageDto, Task, UserDto, WorkspaceDto, WsEvent } from '@task-manager/shared/model'
import { mergeTasks } from './extraTasks'
import { arrivesWithoutFamily, changeExtra, changeList, listChangeOf, MissedEvents, putTask, replay } from './liveTasks'
import { upsertTasks } from './workspace'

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
  updatedAt: '2026-11-03T10:00:00.000Z',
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

const user = {
  id: 'anna',
  login: 'anna',
  firstName: 'Анна',
  lastName: '',
  role: 'member',
  managerId: null,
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
} satisfies UserDto

const list = (tasks: Task[], extra: Partial<WorkspaceDto> = {}): WorkspaceDto => ({ me: user, users: [user], positions: [], divisions: [], units: [], offices: [], tasks, ...extra })
const ids = (workspace: WorkspaceDto) => workspace.tasks.map((t) => t.id)
const message = (taskId: string | null): MessageDto => ({ id: 'm1', chatKey: taskId ?? 'general', taskId, chatId: null, authorId: 'boris', kind: null, payload: null, body: 'Привет', createdAt: '2026-11-03T10:00:00.000Z', editedAt: null, deleted: false, mentions: [], attachments: [], via: null })

describe('what the list does with an event', () => {
  it('puts the task of a task.changed that carries it, and loads the list when it does not', () => {
    const fresh = task('t1')
    expect(listChangeOf({ type: 'task.changed', taskId: 't1', task: fresh })).toEqual({ kind: 'put', task: fresh })
    expect(listChangeOf({ type: 'task.changed', taskId: 't1' }), 'an old server, or a tab on the old protocol').toEqual({ kind: 'reload' })
  })

  it('removes a task that is gone from the person', () => {
    expect(listChangeOf({ type: 'task.removed', taskId: 't1' })).toEqual({ kind: 'remove', taskId: 't1' })
  })

  it('loads the list again on tasks.resync and directory.changed', () => {
    expect(listChangeOf({ type: 'tasks.resync' })).toEqual({ kind: 'reload' })
    expect(listChangeOf({ type: 'directory.changed' })).toEqual({ kind: 'reload' })
  })

  it('moves the counter of a task chat by one for a message that came or went, and of no other chat', () => {
    expect(listChangeOf({ type: 'message.created', message: message('t1') })).toEqual({ kind: 'comments', taskId: 't1', by: 1 })
    expect(listChangeOf({ type: 'message.deleted', message: message('t1') })).toEqual({ kind: 'comments', taskId: 't1', by: -1 })
    expect(listChangeOf({ type: 'message.created', message: message(null) }), 'the general chat and the group chats have no card').toBeNull()
    expect(listChangeOf({ type: 'message.updated', message: message('t1') }), 'an edit does not change the count').toBeNull()
  })

  it('leaves the rest to others', () => {
    const rest: WsEvent[] = [
      { type: 'chat.read', chatKey: 'general', userId: 'u1' },
      { type: 'chat.changed', chatId: 'c1' },
      { type: 'notifications.changed' },
    ]
    for (const event of rest) expect(listChangeOf(event), event.type).toBeNull()
  })
})

describe('putting a task in its place', () => {
  it('replaces the task that is held, and leaves the others where they are', () => {
    const before = list([task('a'), task('b'), task('c')])
    const after = putTask(before, task('b', { title: 'Новое', updatedAt: '2026-11-03T11:00:00.000Z' }))
    expect(ids(after)).toEqual(['a', 'b', 'c'])
    expect(after.tasks[1]!.title).toBe('Новое')
    expect(after.tasks[0]).toBe(before.tasks[0])
    expect(after.me).toBe(before.me)
  })

  it('adds a task the list has not got: made by someone, or given to the person', () => {
    const after = putTask(list([task('a')]), task('new'))
    expect(ids(after)).toEqual(['a', 'new'])
  })

  it('does not rebuild the list for a task it already has just so', () => {
    const before = list([task('a'), task('b')])
    expect(putTask(before, task('a'))).toBe(before)
  })

  it('keeps the task it holds when the event is older: two changes announced at once may arrive in either order', () => {
    const before = list([task('a', { title: 'Второе', updatedAt: '2026-11-03T11:00:00.000Z' })])
    expect(putTask(before, task('a', { title: 'Первое', updatedAt: '2026-11-03T10:00:00.000Z' }))).toBe(before)
    // The same moment is not older: a count of files or checklist items moves without touching it.
    expect(putTask(before, task('a', { title: 'Второе', updatedAt: '2026-11-03T11:00:00.000Z', attachmentCount: 1 })).tasks[0]!.attachmentCount).toBe(1)
  })

  describe('with a window on the done tasks (doneSince)', () => {
    const since = '2026-10-04T00:00:00.000Z'
    const window = (tasks: Task[]) => list(tasks, { doneSince: since })

    it('adds an open task, and a task done within the window', () => {
      expect(ids(putTask(window([]), task('open')))).toEqual(['open'])
      expect(ids(putTask(window([]), task('recent', { status: 'done', completedAt: '2026-11-01T10:00:00.000Z' })))).toEqual(['recent'])
    })

    it('does not add a task done before the window — it comes from the archive — unless it is a subtask of a task the list holds', () => {
      const old = task('old', { status: 'done', completedAt: '2026-08-01T10:00:00.000Z' })
      expect(ids(putTask(window([]), old))).toEqual([])
      expect(ids(putTask(window([task('parent')]), { ...old, parentId: 'parent' }))).toEqual(['parent', 'old'])
      expect(ids(putTask(window([task('other')]), { ...old, parentId: 'parent' }))).toEqual(['other'])
    })

    it('replaces a task it holds whatever its date: it is held', () => {
      const old = task('old', { status: 'done', completedAt: '2026-08-01T10:00:00.000Z' })
      const after = putTask(window([old]), { ...old, title: 'Новое', updatedAt: '2026-11-03T11:00:00.000Z' })
      expect(after.tasks[0]!.title).toBe('Новое')
    })

    it('adds a done task that is not on the window as it was before, when there is no window at all (the demo)', () => {
      const old = task('old', { status: 'done', completedAt: '2026-08-01T10:00:00.000Z' })
      expect(ids(putTask(list([]), old))).toEqual(['old'])
    })
  })
})

describe('changing the list', () => {
  it('removes the task from the list', () => {
    const before = list([task('a'), task('b')])
    expect(ids(changeList(before, { kind: 'remove', taskId: 'a' }))).toEqual(['b'])
    expect(changeList(before, { kind: 'remove', taskId: 'zzz' }), 'a task it never had').toBe(before)
  })

  it('moves the counter of the card by one, never below nothing, and only for a task it holds', () => {
    const before = list([task('a', { commentCount: 2 }), task('b', { commentCount: 0 })])
    expect(changeList(before, { kind: 'comments', taskId: 'a', by: 1 }).tasks[0]!.commentCount).toBe(3)
    expect(changeList(before, { kind: 'comments', taskId: 'a', by: -1 }).tasks[0]!.commentCount).toBe(1)
    expect(changeList(before, { kind: 'comments', taskId: 'b', by: -1 }).tasks[1]!.commentCount).toBe(0)
    expect(changeList(before, { kind: 'comments', taskId: 'zzz', by: 1 })).toBe(before)
    // Nothing but the counter moves.
    const after = changeList(before, { kind: 'comments', taskId: 'a', by: 1 })
    expect(after.tasks[0]).toEqual({ ...before.tasks[0], commentCount: 3 })
    expect(after.tasks[1]).toBe(before.tasks[1])
  })

  it('does not load the list itself: that is the caller’s', () => {
    const before = list([task('a')])
    expect(changeList(before, { kind: 'reload' })).toBe(before)
  })
})

describe('the tasks outside the list', () => {
  const extra = mergeTasks(new Map(), [task('old', { status: 'done', completedAt: '2026-08-01T10:00:00.000Z', commentCount: 1 })])

  it('are brought up to date when they are kept, and none is added', () => {
    const fresh = task('old', { status: 'in_progress', updatedAt: '2026-11-03T12:00:00.000Z' })
    expect(changeExtra(extra, { kind: 'put', task: fresh }).get('old')).toBe(fresh)
    expect(changeExtra(extra, { kind: 'put', task: task('never-kept') })).toBe(extra)
  })

  it('keep the task they hold when the event is older', () => {
    const older = task('old', { updatedAt: '2000-01-01T00:00:00.000Z' })
    expect(changeExtra(extra, { kind: 'put', task: older })).toBe(extra)
  })

  it('drop a task that is gone from the person, and count the messages of a kept task', () => {
    expect(changeExtra(extra, { kind: 'remove', taskId: 'old' }).size).toBe(0)
    expect(changeExtra(extra, { kind: 'remove', taskId: 'zzz' })).toBe(extra)
    expect(changeExtra(extra, { kind: 'comments', taskId: 'old', by: 1 }).get('old')!.commentCount).toBe(2)
    expect(changeExtra(extra, { kind: 'comments', taskId: 'zzz', by: 1 })).toBe(extra)
  })
})

describe('events that come in while the list is being loaded', () => {
  it('are laid over the list that arrives: it was read before they came', () => {
    const missed = new MissedEvents()
    const watch = missed.watch()
    // The load started; meanwhile b changed and c left, and the answer, read earlier, still has them as they were.
    missed.note({ kind: 'put', task: task('b', { title: 'Позже', updatedAt: '2026-11-03T12:00:00.000Z' }) })
    missed.note({ kind: 'remove', taskId: 'c' })
    const loaded = list([task('a'), task('b', { title: 'Раньше', updatedAt: '2026-11-03T10:00:00.000Z' }), task('c')])
    const shown = replay(loaded, watch.caught())
    watch.stop()
    expect(ids(shown)).toEqual(['a', 'b'])
    expect(shown.tasks[1]!.title).toBe('Позже')
  })

  it('do not take the place of a list that already has the change: the older of the two is dropped by updatedAt', () => {
    const missed = new MissedEvents()
    const watch = missed.watch()
    missed.note({ kind: 'put', task: task('b', { title: 'Старое событие', updatedAt: '2026-11-03T10:00:00.000Z' }) })
    const loaded = list([task('b', { title: 'Свежий список', updatedAt: '2026-11-03T12:00:00.000Z' })])
    expect(replay(loaded, watch.caught()).tasks[0]!.title).toBe('Свежий список')
  })

  it('are caught from the start of each load, so loads that overlap each get what came after their own start', () => {
    const missed = new MissedEvents()
    const first = missed.watch()
    missed.note({ kind: 'remove', taskId: 'x' })
    const second = missed.watch()
    missed.note({ kind: 'remove', taskId: 'y' })
    expect(first.caught().map((c) => (c as { taskId: string }).taskId)).toEqual(['x', 'y'])
    expect(second.caught().map((c) => (c as { taskId: string }).taskId)).toEqual(['y'])
    first.stop()
    missed.note({ kind: 'remove', taskId: 'z' })
    expect(first.caught(), 'a load that has ended catches nothing more').toHaveLength(2)
    expect(second.caught()).toHaveLength(2)
  })

  it('catch tasks and removals only: a message counter cannot be told from a load that already counts the message', () => {
    const missed = new MissedEvents()
    const watch = missed.watch()
    missed.note({ kind: 'comments', taskId: 'a', by: 1 })
    missed.note({ kind: 'reload' })
    expect(watch.caught()).toEqual([])
  })

  it('catch nothing when no load is going on', () => {
    const missed = new MissedEvents()
    missed.note({ kind: 'remove', taskId: 'x' })
    expect(missed.watch().caught()).toEqual([])
  })

  it('replay the changes in the order they came: a task that left and came back is there', () => {
    const loaded = list([task('a')])
    const back = task('a', { updatedAt: '2026-11-03T12:00:00.000Z' })
    expect(ids(replay(loaded, [{ kind: 'remove', taskId: 'a' }, { kind: 'put', task: back }]))).toEqual(['a'])
    expect(ids(replay(loaded, [{ kind: 'put', task: back }, { kind: 'remove', taskId: 'a' }]))).toEqual([])
    expect(replay(loaded, [])).toBe(loaded)
  })
})

describe('the list after the events of a whole conversation', () => {
  it('follows a task from its making to its end without a reload', () => {
    let current = list([task('a')])
    const feed: WsEvent[] = [
      { type: 'task.changed', taskId: 'b', task: task('b', { updatedAt: '2026-11-03T10:30:00.000Z' }) },
      { type: 'message.created', message: message('b') },
      { type: 'message.created', message: message('b') },
      { type: 'message.deleted', message: message('b') },
      { type: 'task.changed', taskId: 'b', task: task('b', { status: 'done', completedAt: '2026-11-03T11:00:00.000Z', updatedAt: '2026-11-03T11:00:00.000Z', commentCount: 1 }) },
      { type: 'task.removed', taskId: 'a' },
    ]
    for (const event of feed) {
      const change = listChangeOf(event)
      expect(change?.kind).not.toBe('reload')
      if (change) current = changeList(current, change)
    }
    expect(ids(current)).toEqual(['b'])
    expect(current.tasks[0]).toMatchObject({ status: 'done', commentCount: 1 })
    // upsertTasks is what it stands on: a list that has the task already keeps its place.
    expect(ids(upsertTasks(current, [task('b')]))).toEqual(['b'])
  })
})

describe('a task that comes without its family (independent review R2)', () => {
  const since = { doneSince: '2026-10-05T21:00:00.000Z' }
  it('asks for the list when an old parent comes back with its subtasks, or an old subtask without its parent', () => {
    const held = list([task('a')], since)
    expect(arrivesWithoutFamily(held, task('p', { subtasks: { done: 3, total: 3 } }))).toBe(true)
    expect(arrivesWithoutFamily(held, task('s', { parentId: 'p' }))).toBe(true)
  })

  it('puts a lone task or a subtask of a held parent in place, and lets a held task change', () => {
    const held = list([task('a', { subtasks: { done: 0, total: 2 } })], since)
    expect(arrivesWithoutFamily(held, task('b'))).toBe(false)
    expect(arrivesWithoutFamily(held, task('s', { parentId: 'a' }))).toBe(false)
    expect(arrivesWithoutFamily(held, task('a', { title: 'новое', subtasks: { done: 1, total: 2 } }))).toBe(false)
    // An old done task stays out of the list anyway: nothing to load.
    expect(arrivesWithoutFamily(held, task('old', { status: 'done', completedAt: '2026-01-01T00:00:00.000Z', subtasks: { done: 1, total: 1 } }))).toBe(false)
  })
})
