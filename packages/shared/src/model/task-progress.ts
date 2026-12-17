import { z } from 'zod'

const Percent = z.number().int().min(0).max(100)

export const UpdateTaskProgressInput = z.union([
  z.strictObject({ enabled: z.boolean() }),
  z.strictObject({ percent: Percent }),
  z.strictObject({ enabled: z.literal(true), percent: Percent }),
])
export type UpdateTaskProgressInput = z.infer<typeof UpdateTaskProgressInput>

export interface TaskProgressEntry {
  date: string
  percent: number
  recordedBy: string | null
  recordedAt: string
}

export interface TaskProgressResponse {
  enabled: boolean
  canSetMode: boolean
  canRecord: boolean
  today: string
  history: TaskProgressEntry[]
}
