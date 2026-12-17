import { z } from 'zod'
import type { TaskEventDto } from './api'
import type { TaskEvent } from './types'

// Result validation applies to every submission, including legacy completion callers.
export const TASK_RESULT_COMMENT_MAX = 10000
export const TASK_RESULT_COMMENT_MIN = 10
export const TaskResultComment = z.string().trim().max(TASK_RESULT_COMMENT_MAX)
/** Ordinary completion and the future submission service apply this when requireResultComment is true. */
export const RequiredTaskResultComment = TaskResultComment.min(TASK_RESULT_COMMENT_MIN)
export const SubmitTaskResultInput = z.object({ resultComment: TaskResultComment.optional() }).strict()
export type SubmitTaskResultInput = z.infer<typeof SubmitTaskResultInput>

/** Bind a decision to the submission actually shown, rather than a later concurrent resubmission. */
export const AcceptTaskResultInput = z.object({ submissionEventId: z.string().uuid() }).strict()
export type AcceptTaskResultInput = z.infer<typeof AcceptTaskResultInput>
export const ReturnTaskResultInput = AcceptTaskResultInput.extend({ comment: z.string().trim().min(1).max(10000) })
export type ReturnTaskResultInput = z.infer<typeof ReturnTaskResultInput>

export const ReviewTaskResultInput = z.discriminatedUnion('action', [
  AcceptTaskResultInput.extend({ action: z.literal('accept') }),
  ReturnTaskResultInput.extend({ action: z.literal('return') }),
])
export type ReviewTaskResultInput = z.infer<typeof ReviewTaskResultInput>

/** Event IDs are the attention IDs; never acknowledge all events by task or by a client timestamp. */
export const TaskAttentionAckInput = z.object({ eventIds: z.array(z.string().uuid()).min(1).max(1000) }).strict()
export type TaskAttentionAckInput = z.infer<typeof TaskAttentionAckInput>
export interface TaskAttentionDto extends TaskEventDto {
  taskId: string
  seenAt: string | null
}

/** Immutable payload snapshots in the existing task_events table, not a second review history. */
export interface TaskSubmissionPayload {
  resultComment: string | null
  reviewRequired: boolean
}
export interface TaskReturnPayload {
  submissionEventId: string
  comment: string
}
/** New task_completed events extend their existing payload; legacy events have neither field. */
export interface TaskCompletionSubmissionPayload {
  submissionEventId: string
  submittedAt: string
}
export interface TaskReviewCancellationPayload {
  submissionEventId: string
}
/** Load the complete matching history for intervals, independently of the details UI's 100-event limit. */
export const TASK_REVIEW_HISTORY_EVENTS = [
  'task_submitted', 'task_returned', 'task_completed', 'task_cancelled',
] as const satisfies readonly TaskEvent[]
