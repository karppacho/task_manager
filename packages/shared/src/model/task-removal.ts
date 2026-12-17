import { z } from 'zod'
import type { TaskStatus } from './types'

export const ConfirmTaskRemovalInput = z.object({ previewToken: z.string().min(1).max(1000) })
export type ConfirmTaskRemovalInput = z.infer<typeof ConfirmTaskRemovalInput>
export interface TaskRemovalPreviewDto {
  requestedTaskId: string
  tasks: { id: string; title: string; parentId: string | null; status: TaskStatus; authorId: string }[]
  previewToken: string
}
/** No task content. A repeated confirmation returns this same operation, without new effects. */
export interface TaskRemovalReceiptDto {
  operationId: string
  removedTaskIds: string[]
  removedAt: string
}
