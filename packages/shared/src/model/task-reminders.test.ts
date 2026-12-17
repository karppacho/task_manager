import { describe, expect, it } from 'vitest'
import { canCreateTaskReminder, CreateTaskReminderInput, UpdateTaskReminderInput, TaskReminderListQuery } from './task-reminders'

describe('personal reminders', () => {
  const task = { responsibleId: 'responsible', coexecutorIds: ['coexecutor'], status: 'in_progress' as const, declinedAt: null }
  it('allows each executor only for an active task, with no administrator shortcut', () => {
    expect(canCreateTaskReminder({ id: 'responsible' }, task)).toBe(true)
    expect(canCreateTaskReminder({ id: 'coexecutor' }, task)).toBe(true)
    expect(canCreateTaskReminder({ id: 'owner' }, task)).toBe(false)
    expect(canCreateTaskReminder({ id: 'observer' }, task)).toBe(false)
    for (const status of ['review', 'done'] as const) expect(canCreateTaskReminder({ id: 'responsible' }, { ...task, status })).toBe(false)
    expect(canCreateTaskReminder({ id: 'responsible' }, { ...task, declinedAt: '2026-11-17T09:00:00Z' })).toBe(false)
  })
  it('requires an explicit timezone and does not accept an owner parameter', () => {
    expect(CreateTaskReminderInput.safeParse({ remindAt: '2026-11-18T10:30:00' }).success).toBe(false)
    expect(CreateTaskReminderInput.safeParse({ remindAt: '2026-11-18T10:30:00+03:00', userId: 'other' }).success).toBe(false)
    expect(CreateTaskReminderInput.parse({ remindAt: '2026-11-18T10:30:00+03:00', comment: '  текст  ' }).comment).toBe('текст')
    expect(CreateTaskReminderInput.safeParse({ remindAt: '2026-02-30T10:30:00Z' }).success).toBe(false)
  })
  it('distinguishes clearing a note from an empty update and rejects corrupt cursors', () => {
    const version = '2026-11-17T09:00:00Z'
    expect(UpdateTaskReminderInput.safeParse({ expectedUpdatedAt: version }).success).toBe(false)
    expect(UpdateTaskReminderInput.parse({ expectedUpdatedAt: version, comment: null }).comment).toBeNull()
    expect(TaskReminderListQuery.safeParse({ cursor: 'not-a-cursor' }).success).toBe(false)
    expect(TaskReminderListQuery.safeParse({ limit: 101 }).success).toBe(false)
  })
})
