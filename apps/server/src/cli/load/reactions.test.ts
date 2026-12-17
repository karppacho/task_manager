import type { Task } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { applyToList, DEBOUNCE_MS, eventKey, reactionsTo, type LiveEvent } from './reactions'

const only = (reactions: ReturnType<typeof reactionsTo>) => (Object.keys(reactions) as (keyof typeof reactions)[]).filter((key) => reactions[key])
const task = (id: string, extra: Partial<Task> = {}) =>
  ({ id, parentId: null, status: 'in_progress', completedAt: null, updatedAt: '2026-11-03T10:00:00.000Z', ...extra }) as Task

describe('what the web does with an event', () => {
  it('does not reload the list for a task that changed with the task in the event, or for one that was taken away', () => {
    expect(only(reactionsTo({ type: 'task.changed', taskId: 't1', task: task('t1') }))).toEqual([])
    expect(only(reactionsTo({ type: 'task.removed', taskId: 't1' }))).toEqual(['unread'])
  })

  it('reloads the list on tasks.resync and on directory.changed, and the counters with them: they change which task chats the person sees', () => {
    expect(only(reactionsTo({ type: 'tasks.resync' }))).toEqual(['workspace', 'unread'])
    expect(only(reactionsTo({ type: 'directory.changed' }))).toEqual(['workspace', 'unread'])
  })

  it('reloads the list on a task.changed that has no task in it — the server is the old kind and cannot say what changed', () => {
    expect(only(reactionsTo({ type: 'task.changed', taskId: 't1' }))).toEqual(['workspace'])
  })

  it('does not reload the list for a message in a task chat — the counter on the card moves by one — only the counters of the chats', () => {
    expect(only(reactionsTo({ type: 'message.created', message: { id: 'm', taskId: 't1' } }))).toEqual(['unread'])
    expect(only(reactionsTo({ type: 'message.deleted', message: { id: 'm', taskId: 't1' } }))).toEqual(['unread'])
  })

  it('does the same for the general chat and a group chat', () => {
    expect(only(reactionsTo({ type: 'message.created', message: { id: 'm', taskId: null } }))).toEqual(['unread'])
    expect(only(reactionsTo({ type: 'message.created', message: { id: 'm' } }))).toEqual(['unread'])
  })

  it('does not reload anything for an edited message', () => {
    expect(only(reactionsTo({ type: 'message.updated', message: { id: 'm', taskId: 't1' } }))).toEqual([])
  })

  it('reloads only the bell on notifications.changed: it is no news for the counters of the chats', () => {
    expect(only(reactionsTo({ type: 'notifications.changed' }))).toEqual(['bell'])
  })

  it('reloads the counters on the events of the chats: read marks and group chats', () => {
    expect(only(reactionsTo({ type: 'chat.read' }))).toEqual(['unread'])
    expect(only(reactionsTo({ type: 'chat.changed' }))).toEqual(['unread'])
  })

  it('reloads nothing on an event it has never heard of', () => {
    expect(only(reactionsTo({ type: 'something.new' }))).toEqual([])
  })

  it('waits 300 ms of quiet, as the web does', () => {
    expect(DEBOUNCE_MS).toBe(300)
  })
})

describe('the name of an event', () => {
  it('is task.changed:<task> or message.created:<message>; others have none', () => {
    const named = (event: LiveEvent) => eventKey(event)
    expect(named({ type: 'task.changed', taskId: 't1', task: task('t1') })).toBe('task.changed:t1')
    expect(named({ type: 'message.created', message: { id: 'm1', taskId: 't1' } })).toBe('message.created:m1')
    expect(named({ type: 'task.changed' })).toBeNull()
    expect(named({ type: 'task.removed', taskId: 't1' })).toBeNull()
    expect(named({ type: 'message.deleted', message: { id: 'm1' } })).toBeNull()
    expect(named({ type: 'notifications.changed' })).toBeNull()
  })
})

describe('the list of a client after an event', () => {
  const held = [task('a'), task('b')]

  it('has the task of the event in place of the one held, and keeps the others', () => {
    const fresh = task('b', { updatedAt: '2026-11-03T11:00:00.000Z', status: 'done' })
    const after = applyToList(held, { type: 'task.changed', taskId: 'b', task: fresh })
    expect(after).toEqual([held[0], fresh])
    expect(after[0]).toBe(held[0])
  })

  it('adds a task it has not got — made by another client, or given to this one', () => {
    const next = task('c')
    expect(applyToList(held, { type: 'task.changed', taskId: 'c', task: next })).toEqual([...held, next])
  })

  it('drops a task that was taken away, and does nothing for one it never had', () => {
    expect(applyToList(held, { type: 'task.removed', taskId: 'a' })).toEqual([held[1]])
    expect(applyToList(held, { type: 'task.removed', taskId: 'zzz' })).toBe(held)
  })

  it('keeps the task it holds when the event is older', () => {
    const older = task('a', { updatedAt: '2026-11-01T00:00:00.000Z', status: 'done' })
    expect(applyToList(held, { type: 'task.changed', taskId: 'a', task: older })).toBe(held)
  })

  it('does nothing for an event that has no task, or is not about a task', () => {
    expect(applyToList(held, { type: 'task.changed', taskId: 'a' })).toBe(held)
    expect(applyToList(held, { type: 'tasks.resync' })).toBe(held)
    expect(applyToList(held, { type: 'message.created', message: { id: 'm', taskId: 'a' } })).toBe(held)
  })

  it('does not add a task done before the window, unless it is a subtask of one it holds', () => {
    const since = '2026-10-04T00:00:00.000Z'
    const old = task('old', { status: 'done', completedAt: '2026-08-01T10:00:00.000Z' })
    expect(applyToList(held, { type: 'task.changed', taskId: 'old', task: old }, since)).toBe(held)
    expect(applyToList(held, { type: 'task.changed', taskId: 'old', task: old })).toEqual([...held, old])
    const sub = { ...old, id: 'sub', parentId: 'a' }
    expect(applyToList(held, { type: 'task.changed', taskId: 'sub', task: sub }, since)).toEqual([...held, sub])
    const recent = task('recent', { status: 'done', completedAt: '2026-11-02T10:00:00.000Z' })
    expect(applyToList(held, { type: 'task.changed', taskId: 'recent', task: recent }, since)).toEqual([...held, recent])
  })
})
