import type { TaskAttentionAckResponse, TaskAttentionPage, TaskAttentionSummary } from '@task-manager/shared/model'
import { DEMO, serverApi } from '../../api'

export interface AttentionSource {
  summary(): Promise<TaskAttentionSummary>
  page(taskId: string, before?: string): Promise<TaskAttentionPage>
  ack(eventIds: string[]): Promise<TaskAttentionAckResponse>
}

// The public demo has no personal events. A real server error is never replaced by demo content.
export const attentionSource: AttentionSource = DEMO ? {
  summary: async () => ({ tasks: [] }), page: async () => ({ items: [], nextCursor: null }), ack: async () => ({ eventIds: [] }),
} : { summary: serverApi.attentionSummary, page: serverApi.taskAttention, ack: serverApi.acknowledgeAttention }
