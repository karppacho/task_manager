import type { Actor } from '@task-manager/shared/model'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { composeText, describeEvent, formatDue } from './format'
import { recipientsFor, type RecipientInput } from './recipients'
import { digestBody, lastDigestAt, overdueAt } from './scheduler'

const owner: Actor = { id: 'owner', role: 'owner', isAdmin: true }
const author: Actor = { id: 'author', role: 'member', isAdmin: false }
const task = { authorId: 'author', responsibleId: 'resp', coexecutorIds: ['co1', 'co2'] }

const run = (type: string, actor: Actor | null, extra: Partial<RecipientInput> = {}) =>
  recipientsFor({ type, payload: {}, task, actor, ownerId: 'owner', concernsDirector: true, ...extra })

describe('recipientsFor', () => {
  it('notifies current observers without duplicates, self notices or changing existing role kinds', () => {
    const observing = { ...task, observerIds: ['observer', 'resp', 'author', 'observer'] }
    expect(run('task_created', author, { task: observing }).filter((r) => r.userId === 'resp')).toEqual([{ userId: 'resp', kind: 'assigned' }])
    expect(run('task_created', author, { task: observing }).filter((r) => r.userId === 'observer')).toEqual([{ userId: 'observer', kind: 'changed' }])
    expect(run('task_started', author, { task: observing })).toEqual([{ userId: 'observer', kind: 'started' }, { userId: 'resp', kind: 'started' }])
    expect(run('observers_changed', author, { task: { ...task, observerIds: [] }, payload: { removed: ['observer'] } })).toEqual([])
  })

  it('tells the responsible and coexecutors about a new task, the owner in the digest', () => {
    expect(run('task_created', author)).toEqual([
      { userId: 'resp', kind: 'assigned' },
      { userId: 'co1', kind: 'assigned' },
      { userId: 'co2', kind: 'assigned' },
      { userId: 'owner', kind: 'owner_activity' },
    ])
  })

  it('never tells the author of the action, and the owner gets nothing about own actions', () => {
    expect(run('task_created', { id: 'resp', role: 'member', isAdmin: false }).map((r) => r.userId)).toEqual(['co1', 'co2', 'owner'])
    expect(run('task_created', owner).map((r) => r.kind)).toEqual(['assigned', 'assigned', 'assigned'])
  })

  it('gives the owner one notification, the personal one, when the owner takes part', () => {
    const ownTask = { ...task, responsibleId: 'owner' }
    expect(run('task_created', author, { task: ownTask })).toEqual([
      { userId: 'owner', kind: 'assigned' },
      { userId: 'co1', kind: 'assigned' },
      { userId: 'co2', kind: 'assigned' },
    ])
  })

  it('tells the assignee of a subtask closed together with its parent, but not the one who closed it', () => {
    const byParent = { byParent: { id: 'p', title: 'Основная' } }
    const closer: Actor = { id: 'author', role: 'member', isAdmin: false }
    for (const type of ['task_completed', 'task_cancelled']) {
      expect(run(type, closer, { payload: byParent }).map((r) => r.userId)).toEqual(['resp', 'owner'])
      // The assignee who closes the subtask themselves is not told about it.
      expect(run(type, { id: 'resp', role: 'member', isAdmin: false }, { payload: byParent }).map((r) => r.userId)).toEqual(['author', 'owner'])
      // Without byParent the assignee is not told: they did it.
      expect(run(type, closer).map((r) => r.userId)).not.toContain('resp')
    }
  })

  it('routes closing to the author and reopening to the responsible', () => {
    expect(run('task_completed', { id: 'resp', role: 'member', isAdmin: false })).toEqual([
      { userId: 'author', kind: 'closed' },
      { userId: 'owner', kind: 'owner_activity' },
    ])
    expect(run('task_reopened', author)).toEqual([
      { userId: 'resp', kind: 'closed' },
      { userId: 'owner', kind: 'owner_alert' },
    ])
    expect(run('task_started', { id: 'resp', role: 'member', isAdmin: false })).toEqual([{ userId: 'author', kind: 'started' }])
  })

  it('routes acceptance to the author and current observers once, excluding the actor and unrelated roles', () => {
    const observing = { ...task, observerIds: ['author', 'resp', 'observer', 'observer'] }
    expect(run('task_started', { id: 'resp', role: 'member', isAdmin: false }, { task: observing })).toEqual([
      { userId: 'author', kind: 'started' },
      { userId: 'observer', kind: 'started' },
    ])
    expect(run('task_started', author, { task: { ...task, authorId: 'author', responsibleId: 'author', observerIds: ['author'] } })).toEqual([])
    expect(run('task_started', { id: 'resp', role: 'member', isAdmin: false }, { task: { ...task, observerIds: [] } })).toEqual([{ userId: 'author', kind: 'started' }])
  })

  it('sends due requests to the author and decisions to whoever asked', () => {
    expect(run('due_change_requested', { id: 'resp', role: 'member', isAdmin: false })[0]).toEqual({ userId: 'author', kind: 'due_request' })
    expect(run('due_change_decided', author, { payload: { requestedBy: 'resp', approved: true } })).toEqual([
      { userId: 'resp', kind: 'due_decision' },
    ])
    // The approved due change itself is covered by the decision.
    expect(run('due_changed', author, { payload: { requestId: 'r1' } })).toEqual([{ userId: 'owner', kind: 'owner_activity' }])
    expect(run('due_changed', author)[0]).toEqual({ userId: 'resp', kind: 'changed' })
  })

  it('handles a new responsible and new coexecutors', () => {
    expect(run('task_updated', author, { payload: { changes: { responsibleId: { from: 'old', to: 'resp' } } } })).toEqual([
      { userId: 'resp', kind: 'assigned' },
      { userId: 'old', kind: 'changed' },
    ])
    expect(run('task_updated', author, { payload: { changes: { title: { from: 'a', to: 'b' } } } })).toEqual([])
    expect(run('coexecutors_changed', author, { payload: { added: ['co2'], removed: ['x'] } })).toEqual([{ userId: 'co2', kind: 'assigned' }])
  })

  it('treats system events (actor null): overdue alerts the owner at once, reminders do not', () => {
    expect(run('task_overdue', null)).toEqual([
      { userId: 'resp', kind: 'overdue' },
      { userId: 'owner', kind: 'owner_alert' },
    ])
    expect(run('due_reminder', null)).toEqual([{ userId: 'resp', kind: 'reminder' }])
  })
})

describe('notification text', () => {
  const name = (id: unknown) => (id === 'resp' ? 'Пётр Сидоров' : 'Кто-то')
  const full = { parentId: null, responsibleId: 'resp', coexecutorIds: ['co1'], dueDate: '2026-11-03', dueTime: '15:00' }

  // A date outside the current year has its year, so the text of a 2026 date depends on the clock: pinned to a day of 2026.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-03T09:00:00Z'))
  })
  afterAll(() => vi.useRealTimers())

  it('formats due dates in Russian', () => {
    expect(formatDue({ dueDate: '2026-11-03', dueTime: null })).toBe('3 ноя')
    expect(formatDue({ dueDate: '2026-05-31', dueTime: '09:30' })).toBe('31 мая, 09:30')
  })

  it('adds the year to a date outside the current year (Moscow), and only to it', () => {
    const now = new Date('2026-11-03T12:00:00Z')
    expect(formatDue({ dueDate: '2026-11-03', dueTime: null }, now)).toBe('3 ноя')
    expect(formatDue({ dueDate: '2027-01-12', dueTime: null }, now)).toBe('12 янв 2027')
    expect(formatDue({ dueDate: '2025-12-31', dueTime: '09:30' }, now)).toBe('31 дек 2025, 09:30')
    // The year turns at midnight in Moscow, three hours before it does in UTC.
    expect(formatDue({ dueDate: '2027-01-01', dueTime: null }, new Date('2026-12-31T20:59:00Z'))).toBe('1 янв 2027')
    expect(formatDue({ dueDate: '2027-01-01', dueTime: null }, new Date('2026-12-31T21:01:00Z'))).toBe('1 янв')
  })

  it('writes the year in a notice about a deadline of another year, and not in the same notice about this year', () => {
    vi.setSystemTime(new Date('2026-12-20T09:00:00Z'))
    try {
      const moved = (to: string) =>
        describeEvent({
          type: 'due_changed',
          payload: { from: { dueDate: '2026-12-28', dueTime: null }, to: { dueDate: to, dueTime: '10:00' } },
          task: full,
          recipientId: 'resp',
          name,
        }).detail
      expect(moved('2027-01-12')).toBe('срок 28 дек → 12 янв 2027, 10:00')
      expect(moved('2026-12-30')).toBe('срок 28 дек → 30 дек, 10:00')
    } finally {
      vi.setSystemTime(new Date('2026-11-03T09:00:00Z'))
    }
  })

  it('merges several events of one change for one person', () => {
    const created = describeEvent({ type: 'task_created', payload: {}, task: full, recipientId: 'resp', name })
    const hot = describeEvent({ type: 'hot_set', payload: {}, task: full, recipientId: 'resp', name })
    expect(composeText([created, hot], 'Отчёт', 'Ольга Иванова')).toEqual({
      title: 'Новая задача · Ольга Иванова',
      body: '«Отчёт» · срок 3 ноя, 15:00 · приоритет «Горит»',
    })
  })

  it('speaks to the coexecutor and the owner differently', () => {
    expect(describeEvent({ type: 'task_created', payload: {}, task: full, recipientId: 'co1', name }).what).toBe('Вас добавили соисполнителем')
    expect(describeEvent({ type: 'task_created', payload: {}, task: full, recipientId: 'owner', name }).detail).toBe(
      'ответственный Пётр Сидоров, срок 3 ноя, 15:00',
    )
  })

  it('names the parent task when a subtask is closed with it, and says nothing of points', () => {
    const byParent = { from: 'in_progress', to: 'done', byParent: { id: 'p', title: 'Основная' } }
    const done = describeEvent({ type: 'task_completed', payload: byParent, task: full, recipientId: 'resp', name })
    const cancelled = describeEvent({ type: 'task_cancelled', payload: byParent, task: full, recipientId: 'resp', name })
    expect(done).toEqual({ what: 'Подзадача завершена', detail: 'вместе с основной задачей «Основная»' })
    expect(cancelled).toEqual({ what: 'Подзадача отменена', detail: 'вместе с основной задачей «Основная»' })
    expect(composeText([done], 'Подзадача', 'Пётр Сидоров')).toEqual({
      title: 'Подзадача завершена · Пётр Сидоров',
      body: '«Подзадача» · вместе с основной задачей «Основная»',
    })
  })

  it('carries the comment of finishing, cancelling and reopening', () => {
    const line = (type: string, payload: Record<string, unknown>) => describeEvent({ type, payload, task: full, recipientId: 'author', name })
    expect(line('task_completed', { from: 'in_progress', to: 'done', comment: '  Готово, акт приложен  ' })).toEqual({
      what: 'Задача завершена',
      detail: 'Готово, акт приложен',
    })
    // No comment, a blank one or not a string: nothing to add.
    expect(line('task_completed', { from: 'in_progress', to: 'done' })).toEqual({ what: 'Задача завершена', detail: null })
    expect(line('task_completed', { comment: '   ' }).detail).toBeNull()
    expect(line('task_completed', { comment: 42 }).detail).toBeNull()
    expect(line('task_cancelled', { comment: 'Уже не нужно' }).detail).toBe('Уже не нужно')
    expect(line('task_reopened', { comment: 'Нет фотографий' }).detail).toBe('Нет фотографий')
    expect(composeText([line('task_completed', { comment: 'Готово, акт приложен' })], 'Отчёт', 'Пётр Сидоров')).toEqual({
      title: 'Задача завершена · Пётр Сидоров',
      body: '«Отчёт» · Готово, акт приложен',
    })
  })

  it('names acceptance and carries its optional comment', () => {
    const line = describeEvent({ type: 'task_started', payload: { comment: '  Начал  ' }, task: full, recipientId: 'author', name })
    expect(composeText([line], 'Отчёт', 'Пётр Сидоров')).toEqual({ title: 'Задача принята в работу · Пётр Сидоров', body: '«Отчёт» · Начал' })
    expect(describeEvent({ type: 'task_started', payload: {}, task: full, recipientId: 'author', name })).toEqual({ what: 'Задача принята в работу', detail: null })
  })
})

describe('scheduler times', () => {
  it('makes a task overdue after its time, or at 09:00 Moscow the next day without one', () => {
    expect(overdueAt({ dueDate: '2026-12-14', dueTime: '15:00' }).toISOString()).toBe('2026-12-14T12:00:00.000Z')
    expect(overdueAt({ dueDate: '2026-12-14', dueTime: null }).toISOString()).toBe('2026-12-15T06:00:00.000Z')
  })

  it('finds the latest 18:00 Moscow digest moment', () => {
    expect(lastDigestAt(new Date('2026-12-07T15:00:00Z')).toISOString()).toBe('2026-12-07T15:00:00.000Z')
    expect(lastDigestAt(new Date('2026-12-07T14:59:59Z')).toISOString()).toBe('2026-12-06T15:00:00.000Z')
  })

  it('summarises the day with Russian plurals', () => {
    expect(digestBody(['task_created', 'task_created', 'task_created', 'task_completed', 'due_changed', 'hot_set'])).toBe(
      'За день: 3 новые задачи, 1 задача завершена, 1 перенос срока, 1 другое событие',
    )
    expect(digestBody(Array(11).fill('task_created'))).toBe('За день: 11 новых задач')
  })
})

describe('recipientsFor: the owner hears only about directors\' tasks', () => {
  it('nothing for the owner deeper in the company; people involved still hear', () => {
    expect(run('task_created', author, { concernsDirector: false })).toEqual([
      { userId: 'resp', kind: 'assigned' },
      { userId: 'co1', kind: 'assigned' },
      { userId: 'co2', kind: 'assigned' },
    ])
    expect(run('task_overdue', null, { concernsDirector: false })).toEqual([{ userId: 'resp', kind: 'overdue' }])
  })
})
