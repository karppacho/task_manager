import { z } from 'zod'
import { DEFAULT_PRIORITY, TASK_STATUSES, PRIORITIES } from './types'
import { taskDivisionFields, validNewTaskDivisionFields } from './company-structure'
import { TaskResultComment } from './task-review'

const isCalendarDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export const DateString = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Ожидается дата YYYY-MM-DD')
  .refine(isCalendarDate, 'Несуществующая дата')

export const TimeString = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Ожидается время HH:mm')

const Id = z.string().min(1)
const Title = z.string().trim().min(1).max(200)
const Description = z.string().max(10000)
const taskAudienceFields = {
  visibility: z.enum(['private', 'open']).optional(),
  audienceUnitIds: z.array(z.uuid()).optional(),
  audienceOfficeIds: z.array(z.uuid()).optional(),
  responsibleIds: z.array(z.uuid()).min(1).optional(),
}

/** Text of one checklist item: when it is added to a task and when it is typed into the new-task form. */
export const ChecklistText = z.string().trim().min(1).max(500)
/** Checklist items a task can be created with. */
export const MAX_CHECKLIST_ITEMS = 50
/** Subtasks a task can be created with. */
export const MAX_SUBTASKS_AT_CREATE = 20

/**
 * A subtask made together with its task. Only what the person fills in per row: the server fixes the rest
 * (priority «Средний», no coexecutors, no required document).
 */
export const NewSubtaskInput = z.object({
  ...taskAudienceFields,
  ...taskDivisionFields,
  title: Title,
  responsibleId: Id,
  dueDate: DateString,
  dueTime: TimeString.optional(),
  requireResultComment: z.boolean().optional(),
  /** Checklist items of the subtask, in this order. */
  checklist: z.array(ChecklistText).max(MAX_CHECKLIST_ITEMS).optional(),
}).refine(validNewTaskDivisionFields, { message: 'Подразделение задачи не согласовано с режимом', path: ['divisionId'] })
export type NewSubtaskInput = z.infer<typeof NewSubtaskInput>

export const CreateTaskInput = z.object({
  ...taskAudienceFields,
  ...taskDivisionFields,
  title: Title,
  description: Description.default(''),
  responsibleId: Id,
  coexecutorIds: z.array(Id).default([]),
  priority: z.enum(PRIORITIES).default(DEFAULT_PRIORITY),
  dueDate: DateString,
  dueTime: TimeString.optional(),
  startDate: DateString.optional(),
  requiresDocument: z.boolean().default(false),
  requireResultComment: z.boolean().optional(),
  parentId: Id.optional(),
  /** Checklist items created together with the task, in this order. */
  checklist: z.array(ChecklistText).max(MAX_CHECKLIST_ITEMS).optional(),
  /** Subtasks created together with the task, all or nothing. Not with `parentId`: a subtask has none of its own. */
  subtasks: z.array(NewSubtaskInput).max(MAX_SUBTASKS_AT_CREATE).optional(),
  /** With a second hot task: lower the responsible's other hot task to «Высокий» in the same step. */
  replaceHot: z.literal(true).optional(),
  /** For a team, bind confirmation to the holder returned with hot_limit. */
  replaceHotTaskId: z.uuid().transform(id => id.toLowerCase()).optional(),
}).refine(validNewTaskDivisionFields, { message: 'Подразделение задачи не согласовано с режимом', path: ['divisionId'] })
export type CreateTaskInput = z.infer<typeof CreateTaskInput>

// No defaults here: an absent field means "leave unchanged", null clears an optional one.
export const UpdateTaskInput = z.object({
  ...taskAudienceFields,
  ...taskDivisionFields,
  title: Title.optional(),
  description: Description.optional(),
  responsibleId: Id.optional(),
  priority: z.enum(PRIORITIES).optional(),
  dueDate: DateString.optional(),
  dueTime: TimeString.nullable().optional(),
  startDate: DateString.nullable().optional(),
  requiresDocument: z.boolean().optional(),
  requireResultComment: z.boolean().optional(),
  /** See CreateTaskInput.replaceHot. */
  replaceHot: z.literal(true).optional(),
  /** The version of the task the caller last read, if the caller checks for concurrent edits. */
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
})
export type UpdateTaskInput = z.infer<typeof UpdateTaskInput>

export const AddTaskResponsiblesInput = z.object({
  responsibleIds: z.array(z.uuid().transform(id => id.toLowerCase())).min(1),
  /** The hot task specifically confirmed for demotion on a retry. */
  replaceHotTaskId: z.uuid().transform(id => id.toLowerCase()).optional(),
})
export type AddTaskResponsiblesInput = z.infer<typeof AddTaskResponsiblesInput>

/** Replace one assignment without submitting a potentially stale copy of the entire team. */
export const ReplaceTaskResponsibleInput = z.object({
  fromResponsibleId: z.uuid().transform(id => id.toLowerCase()),
  toResponsibleId: z.uuid().transform(id => id.toLowerCase()),
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
  replaceHotTaskId: z.uuid().transform(id => id.toLowerCase()).optional(),
}).strict()
export type ReplaceTaskResponsibleInput = z.infer<typeof ReplaceTaskResponsibleInput>

/** Only the people leaving the task. The server verifies the remaining team under lock. */
export const RemoveTaskResponsiblesInput = z.object({
  responsibleIds: z.array(z.uuid().transform(id => id.toLowerCase())).min(1)
    .refine(ids => new Set(ids).size === ids.length, 'Укажите сотрудников без повторов'),
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type RemoveTaskResponsiblesInput = z.infer<typeof RemoveTaskResponsiblesInput>

export const TransitionInput = z.object({
  to: z.enum(TASK_STATUSES),
  comment: z.string().max(10000).optional(),
  /** The result of this completion, independently of a transition/reopen/cancellation reason. */
  resultComment: TaskResultComment.optional(),
  cancelled: z.boolean().optional(),
  /** The author or the owner confirms closing the task together with its open subtasks; only `true` is a value. */
  withSubtasks: z.literal(true).optional(),
})
export type TransitionInput = z.infer<typeof TransitionInput>

export const DueChangeRequestInput = z.object({
  dueDate: DateString,
  dueTime: TimeString.optional(),
  reason: z.string().trim().min(1).max(1000),
})
export type DueChangeRequestInput = z.infer<typeof DueChangeRequestInput>
