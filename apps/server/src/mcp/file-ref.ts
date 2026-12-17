import type { AttachmentDto } from '@task-manager/shared/model'
import { z } from 'zod'

/** Metadata only: MCP never exposes storage keys or download/preview URLs. */
export const FileOut = z.strictObject({
  id: z.string(),
  name: z.string(),
  size: z.number().describe('Размер в байтах'),
  created_at: z.string(),
  author: z.string().describe('Кто приложил'),
  source: z.enum(['task', 'comment']).describe('Файл самой задачи или нового/отправленного комментария'),
  comment_id: z.string().nullable().describe('ID комментария; null для файла задачи и пока комментарий не отправлен'),
})

export type FileRef = z.infer<typeof FileOut>

export function fileOf(file: AttachmentDto, nameOf: (userId: string) => string): FileRef {
  return {
    id: file.id, name: file.fileName, size: file.sizeBytes, created_at: file.createdAt,
    author: nameOf(file.uploadedBy), source: file.taskId === null ? 'comment' : 'task', comment_id: file.messageId,
  }
}

/** IDs and provenance are also in text for clients that ignore structuredContent. */
export function fileRefsText(files: readonly FileRef[]): string {
  return files.map((file) => `«${file.name}» (id ${file.id}, ${file.source === 'task' ? 'файл задачи' : file.comment_id ? `комментарий ${file.comment_id}` : 'подготовлен для комментария'})`).join(', ')
}
