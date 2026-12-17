import { describe, expect, it } from 'vitest'
import type { MessageDto, Task, WsEvent } from '@task-manager/shared/model'
import { movesUnread } from './useUnread'

const message = { id: 'm1', taskId: 't1' } as MessageDto
const task = { id: 't1' } as Task

// The counters of the sidebar are read from /chats/unread. A task that changes is the most frequent event there is, and moves no counter.
describe('which live events read the unread counters again', () => {
  it('does not read them for a task that changed, with the task or without it', () => {
    expect(movesUnread({ type: 'task.changed', taskId: 't1', task })).toBe(false)
    expect(movesUnread({ type: 'task.changed', taskId: 't1' })).toBe(false)
  })

  it('does not read them for an edited message, the bell, or nothing it knows', () => {
    expect(movesUnread({ type: 'message.updated', message })).toBe(false)
    expect(movesUnread({ type: 'notifications.changed' })).toBe(false)
    expect(movesUnread({ type: 'something.new' } as unknown as WsEvent)).toBe(false)
  })

  it('reads them for the events of the chats: a message came or went, a read mark, a group or direct chat', () => {
    expect(movesUnread({ type: 'message.created', message })).toBe(true)
    expect(movesUnread({ type: 'message.deleted', message })).toBe(true)
    expect(movesUnread({ type: 'chat.read', chatKey: 'general', userId: 'u1' })).toBe(true)
    expect(movesUnread({ type: 'chat.changed', chatId: 'c1' })).toBe(true)
  })

  it('reads them when the task chats the person sees change: a task that left, a list to load again, the directory', () => {
    expect(movesUnread({ type: 'task.removed', taskId: 't1' })).toBe(true)
    expect(movesUnread({ type: 'tasks.resync' })).toBe(true)
    expect(movesUnread({ type: 'directory.changed' })).toBe(true)
  })
})
