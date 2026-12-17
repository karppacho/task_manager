import { responsibleIdsOf } from './types'
import { z } from 'zod'
import type { Actor, Task } from './types'

export const TASK_REMINDER_COMMENT_MAX = 2000
export const TASK_REMINDER_STATES = ['pending', 'triggered', 'cancelled'] as const
export type TaskReminderState = (typeof TASK_REMINDER_STATES)[number]
export const ReminderInstant = z.string().datetime({ offset: true })
const Comment = z.string().trim().max(TASK_REMINDER_COMMENT_MAX).nullable()

export const CreateTaskReminderInput = z.object({ remindAt: ReminderInstant, comment: Comment.optional() }).strict()
export type CreateTaskReminderInput = z.infer<typeof CreateTaskReminderInput>
export const UpdateTaskReminderInput = z.object({
  expectedUpdatedAt: ReminderInstant,
  remindAt: ReminderInstant.optional(),
  comment: Comment.optional(),
}).strict().refine(input => input.remindAt !== undefined || input.comment !== undefined, { message: 'Укажите новое время или комментарий' })
export type UpdateTaskReminderInput = z.infer<typeof UpdateTaskReminderInput>
export const CancelTaskReminderInput = z.object({ expectedUpdatedAt: ReminderInstant }).strict()
export type CancelTaskReminderInput = z.infer<typeof CancelTaskReminderInput>
export const TaskReminderListQuery = z.object({
  taskId: z.string().uuid().optional(),
  state: z.enum(TASK_REMINDER_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(100).refine(value => {
    const [at, id, extra] = value.split('|')
    return !extra && ReminderInstant.safeParse(at).success && z.string().uuid().safeParse(id).success
  }, { message: 'Некорректная страница напоминаний' }).optional(),
}).strict()
export type TaskReminderListQuery = z.input<typeof TaskReminderListQuery>

export interface TaskReminderDto {
  id: string
  taskId: string
  remindAt: string
  comment: string | null
  state: TaskReminderState
  updatedAt: string
}
export interface TaskReminderForTask { reminder: TaskReminderDto | null; canCreate: boolean }
export interface TaskRemindersPage { items: TaskReminderDto[]; nextCursor: string | null }

/** Personal scheduling grants no right to change the task or notify another employee. */
export function canCreateTaskReminder(actor: Pick<Actor, 'id'>, task: Pick<Task, 'responsibleId' | 'responsibleIds' | 'coexecutorIds' | 'status' | 'declinedAt'>): boolean {
  return (task.status === 'new' || task.status === 'in_progress') && task.declinedAt === null &&
    (responsibleIdsOf(task).includes(actor.id) || task.coexecutorIds.includes(actor.id))
}
