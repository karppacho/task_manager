import { z } from 'zod'
import { DateString } from './schemas'

const Id = z.uuid().transform(id => id.toLowerCase())

export const DailyReportOwnItemInput = z.strictObject({
  id: Id,
  title: z.string().trim().min(1).max(200),
  dueDate: DateString,
  status: z.enum(['active', 'completed']),
})

export const SaveDailyReportInput = z.strictObject({
  expectedVersion: z.number().int().min(0).max(2147483646),
  workedTaskIds: z.array(Id).max(500),
  ownItems: z.array(DailyReportOwnItemInput).max(25),
}).superRefine(({ workedTaskIds, ownItems }, ctx) => {
  if (new Set(workedTaskIds).size !== workedTaskIds.length) {
    ctx.addIssue({ code: 'custom', path: ['workedTaskIds'], message: 'Уберите повторяющиеся задачи' })
  }
  if (new Set(ownItems.map(item => item.id)).size !== ownItems.length) {
    ctx.addIssue({ code: 'custom', path: ['ownItems'], message: 'Уберите повторяющиеся пункты' })
  }
  if (!workedTaskIds.length && !ownItems.length) {
    ctx.addIssue({ code: 'custom', message: 'Отметьте задачу или добавьте свой пункт' })
  }
})
export type SaveDailyReportInput = z.infer<typeof SaveDailyReportInput>
export type DailyReportOwnItemInput = z.infer<typeof DailyReportOwnItemInput>

export interface DailyReportTaskRef {
  id: string
  title: string
}

export interface DailyReportOwnItem extends DailyReportOwnItemInput {
  taskId: string
}

export interface DailyReportDay {
  date: string
  reminder: { id: string; sentAt: string; shiftEndsAt: string | null } | null
  report: {
    id: string
    messageId: string
    version: number
    updatedAt: string
    workedTasks: DailyReportTaskRef[]
    ownItems: DailyReportOwnItem[]
  } | null
}

export interface DailyReportsResponse {
  days: DailyReportDay[]
  candidateTasks: (DailyReportTaskRef & { createdDate: string })[]
}
