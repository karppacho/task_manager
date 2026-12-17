import type { CreateTaskReminderInput, UpdateTaskReminderInput, TaskReminderDto, TaskReminderForTask } from '@task-manager/shared/model'
import { request } from '../api/http'

export const reminderApi = {
  forTask: (taskId: string) => request<TaskReminderForTask>('GET', `/tasks/${encodeURIComponent(taskId)}/reminder`),
  create: (taskId: string, input: CreateTaskReminderInput) => request<TaskReminderDto>('POST', `/tasks/${encodeURIComponent(taskId)}/reminder`, input),
  update: (id: string, input: UpdateTaskReminderInput) => request<TaskReminderDto>('PATCH', `/task-reminders/${encodeURIComponent(id)}`, input),
  cancel: (reminder: TaskReminderDto) => request<TaskReminderDto>('POST', `/task-reminders/${encodeURIComponent(reminder.id)}/cancel`, { expectedUpdatedAt: reminder.updatedAt }),
}
