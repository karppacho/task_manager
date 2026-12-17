import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { MessageInput } from '@task-manager/shared/model'
import { count, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { checklistItems, messages } from '../../db/schema'
import { isUuid } from '../../modules/tasks/repository'
import { CommentOut, contentReplayGuard, defineTool, DESTRUCTIVE, fail, IDEMPOTENT, ok, once, requestIdField, taskIdField, WRITE, type Kit } from '../common'
import { fileRefsText } from '../file-ref'
import { commentOf } from './read-history'

const ChecklistItemOut = z.object({ id: z.string(), text: z.string(), done: z.boolean() })
const LegacyCommentReceipt = z.strictObject({
  comment: CommentOut.omit({ files: true }).strict(), repeated: z.literal(true),
})

/** Older add_comment could only create text: enrich its exact replay DTO without rewriting the saved receipt. */
function withLegacyCommentFiles(result: CallToolResult): CallToolResult {
  if (result.isError) return result
  const legacy = LegacyCommentReceipt.safeParse(result.structuredContent)
  return legacy.success ? { ...result, structuredContent: { ...legacy.data, comment: { ...legacy.data.comment, files: [] } } } : result
}
const ChecklistProgressOut = z
  .object({ done: z.number(), total: z.number() })
  .describe('Прогресс чек-листа задачи: сколько пунктов отмечено выполненными из скольких')

const itemIdField = z.string().trim().min(1).describe('Идентификатор пункта чек-листа из get_task (у пользователя не спрашивать)')
const commentIdField = z
  .string()
  .trim()
  .min(1)
  .describe('Идентификатор комментария из ответа add_comment, list_comments или get_task (у пользователя не спрашивать)')

const progressText = ({ done, total }: { done: number; total: number }) => (total === 0 ? 'Чек-лист теперь пуст.' : `Выполнено ${done} из ${total}.`)

const noItem = () =>
  fail('Пункт чек-листа не найден. Возьмите его id из get_task.', { code: 'not_found', category: 'not_found', field: 'item_id' })
const noComment = () =>
  fail('Комментарий не найден. Через нейросеть доступны только комментарии в чатах задач; id берите из list_comments или get_task.', {
    code: 'not_found',
    category: 'not_found',
    field: 'comment_id',
  })

/** What is inside a task: comments (its chat) and the checklist. */
export function registerContentTools(server: McpServer, kit: Kit): void {
  const { ctx, load } = kit
  const { actor, services, db } = ctx

  // The reads below only fill the answer text and tell «not found» early: who may change what is up to the services.

  /** A checklist item by id, null when there is none. */
  async function itemRow(itemId: string) {
    if (!isUuid(itemId)) return null
    const [row] = await db
      .select({ id: checklistItems.id, taskId: checklistItems.taskId, text: checklistItems.text, done: checklistItems.done })
      .from(checklistItems)
      .where(eq(checklistItems.id, itemId))
    return row ?? null
  }

  /** The same count as the checklist counter of a task in the web app. */
  async function progress(taskId: string) {
    const [row] = await db
      .select({ total: count(), done: sql<number>`count(*) filter (where ${checklistItems.done})`.mapWith(Number) })
      .from(checklistItems)
      .where(eq(checklistItems.taskId, taskId))
    return { done: row?.done ?? 0, total: row?.total ?? 0 }
  }

  /** A message of a task's chat. The general, group and direct chats are off limits for an assistant: their messages count as missing. */
  async function taskComment(commentId: string) {
    if (!isUuid(commentId)) return null
    const [row] = await db.select({ id: messages.id, taskId: messages.taskId, body: messages.body }).from(messages).where(eq(messages.id, commentId))
    return row?.taskId ? { id: row.id, taskId: row.taskId, body: row.body } : null
  }

  defineTool(
    server,
    kit,
    'add_comment',
    {
      title: 'Добавить комментарий',
      description:
        'Пишет сообщение в чат задачи от имени пользователя — только в чат задачи (общий чат, группы и личные чаты нейросети недоступны). ' +
        'Файлы сначала подготовь через attach_file с target=comment, затем передай их attachment_id в attachment_ids: сообщение и все файлы отправляются целиком либо не отправляются. ' +
        'Порядок файлов сохраняется; не больше 10 файлов. Для комментария только с файлами передай text="". Повтор после обрыва — с тем же request_id. ' +
        'Комментарий к принятию, завершению или возврату передавай в comment самого действия, а не отдельным сообщением.',
      input: {
        task_id: taskIdField,
        text: MessageInput.shape.body.describe('Текст комментария (до 4000 символов); пустой только при файлах'),
        attachment_ids: MessageInput.shape.attachmentIds.describe('ID подготовленных для этого комментария файлов из attach_file (до 10)'),
        request_id: requestIdField,
      },
      output: { comment: CommentOut },
      annotations: WRITE,
    },
    ({ task_id, text, attachment_ids, request_id }) =>
      once(kit, 'add_comment', request_id, async () => {
        const input = MessageInput.parse({ body: text, attachmentIds: attachment_ids })
        const message = await services.chats.postToTask(actor, task_id, input)
        const dir = await load()
        const comment = commentOf(kit, dir, task_id, message)
        const attached = comment.files.length ? ` Файлы: ${fileRefsText(comment.files)}.` : ''
        return ok(`Комментарий добавлен в чат задачи (id ${message.id}).${attached}`, { comment })
      }, { checkReplay: contentReplayGuard(kit) }).then(withLegacyCommentFiles),
  )

  defineTool(
    server,
    kit,
    'edit_comment',
    {
      title: 'Исправить комментарий',
      description:
        'Исправляет текст своего комментария в чате задачи. Только свои комментарии и только в течение 15 минут после отправки — как в приложении; ' +
        'общий чат, группы и личные чаты недоступны. Правь только тот комментарий, который пользователь указал или который ты сам только что написал ' +
        '(id — из ответа add_comment, list_comments или get_task): «похожий» по догадке не правь. id у пользователя не спрашивай.',
      input: {
        comment_id: commentIdField,
        text: z.string().trim().min(1).max(4000).describe('Новый текст комментария целиком (до 4000 символов)'),
      },
      output: { comment: CommentOut },
      annotations: IDEMPOTENT,
    },
    async ({ comment_id, text }) => {
      const before = await taskComment(comment_id)
      if (!before) return noComment()
      const message = await services.chats.edit(actor, before.id, { body: text })
      const dir = await load()
      return ok(before.body === text ? 'Комментарий не изменён: текст тот же.' : 'Комментарий исправлен.', {
        comment: commentOf(kit, dir, before.taskId, message),
      })
    },
  )

  defineTool(
    server,
    kit,
    'delete_comment',
    {
      title: 'Удалить комментарий',
      description:
        'Удаляет свой комментарий в чате задачи (в чате остаётся «Сообщение удалено»). Только свои комментарии и только в течение 15 минут после отправки — ' +
        'как в приложении; общий чат, группы и личные чаты недоступны. Удаляй только тот комментарий, который пользователь указал или который ты сам ' +
        'только что написал по его просьбе (id — из ответа add_comment, list_comments или get_task): «похожий» по догадке не удаляй. id у пользователя не спрашивай.',
      input: { comment_id: commentIdField },
      output: { deleted: z.boolean(), comment_id: z.string(), task_id: z.string() },
      annotations: DESTRUCTIVE,
    },
    async ({ comment_id }) => {
      const before = await taskComment(comment_id)
      if (!before) return noComment()
      await services.chats.remove(actor, before.id)
      return ok('Комментарий удалён.', { deleted: true, comment_id: before.id, task_id: before.taskId })
    },
  )

  defineTool(
    server,
    kit,
    'checklist_add',
    {
      title: 'Добавить пункт в чек-лист',
      description:
        'Добавляет пункт в чек-лист задачи. Вызывай, когда пользователь просит добавить пункт, шаг или дело в чек-лист; несколько пунктов — отдельный вызов на каждый. ' +
        'Задачу найди сам по названию (list_tasks): id и технические параметры у пользователя не спрашивай. ' +
        'Чек-лист меняют постановщик, собственник, сотрудник с правом менять чужие задачи и ответственный; в завершённой задаче он закрыт.',
      input: {
        task_id: taskIdField,
        text: z.string().trim().min(1).max(500).describe('Текст пункта (до 500 символов)'),
        request_id: requestIdField,
      },
      output: { item: ChecklistItemOut, task_id: z.string(), checklist: ChecklistProgressOut },
      annotations: WRITE,
    },
    ({ task_id, text, request_id }) =>
      once(kit, 'checklist_add', request_id, async () => {
        const item = await services.tasks.addChecklistItem(actor, task_id, { text })
        const checklist = await progress(task_id)
        return ok(`Пункт добавлен в чек-лист (id ${item.id}): «${item.text}». ${progressText(checklist)}`, {
          item: { id: item.id, text: item.text, done: item.done },
          task_id,
          checklist,
        })
      }),
  )

  defineTool(
    server,
    kit,
    'checklist_update',
    {
      title: 'Изменить пункт чек-листа',
      description:
        'Отмечает пункт чек-листа выполненным (done=true), снимает отметку (done=false) или переименовывает пункт (text). Передавай только то, что просили изменить. ' +
        'Пункт найди в get_task по тексту: id у пользователя не спрашивай; если подходящих пунктов несколько — покажи короткий выбор и спроси. ' +
        'Права те же, что при добавлении пункта.',
      input: {
        item_id: itemIdField,
        text: z.string().trim().min(1).max(500).optional().describe('Новый текст пункта (до 500 символов)'),
        done: z.boolean().optional().describe('true — отметить выполненным, false — снять отметку'),
      },
      output: { item: ChecklistItemOut, task_id: z.string(), checklist: ChecklistProgressOut },
      annotations: IDEMPOTENT,
    },
    async ({ item_id, text, done }) => {
      if (text === undefined && done === undefined) {
        return fail('Укажите, что изменить в пункте: новый текст (text) или отметку (done).', {
          code: 'validation',
          category: 'validation',
          details: { fields: ['text', 'done'] },
        })
      }
      const before = await itemRow(item_id)
      if (!before) return noItem()
      const item = await services.tasks.updateChecklistItem(actor, before.id, { text, done })
      const checklist = await progress(before.taskId)
      const changes = [
        ...(text !== undefined && text !== before.text ? ['переименован'] : []),
        ...(done !== undefined && done !== before.done ? [done ? 'отмечен выполненным' : 'отметка снята'] : []),
      ]
      return ok(
        `Пункт «${item.text}»: ${changes.length > 0 ? changes.join(', ') : 'уже в таком виде, ничего не менялось'}. ${progressText(checklist)}`,
        { item: { id: item.id, text: item.text, done: item.done }, task_id: before.taskId, checklist },
      )
    },
  )

  defineTool(
    server,
    kit,
    'checklist_remove',
    {
      title: 'Удалить пункт чек-листа',
      description:
        'Удаляет пункт из чек-листа безвозвратно. Вызывай, только когда пользователь прямо просит удалить пункт; чтобы закрыть пункт, используй checklist_update с done=true. ' +
        'Пункт найди в get_task точно по тексту, «похожий» по догадке не удаляй; id у пользователя не спрашивай. Права те же, что при добавлении пункта.',
      input: { item_id: itemIdField },
      output: { removed_item_id: z.string(), task_id: z.string(), checklist: ChecklistProgressOut },
      annotations: DESTRUCTIVE,
    },
    async ({ item_id }) => {
      const before = await itemRow(item_id)
      if (!before) return noItem()
      await services.tasks.deleteChecklistItem(actor, before.id)
      const checklist = await progress(before.taskId)
      return ok(`Пункт «${before.text}» удалён из чек-листа. ${progressText(checklist)}`, {
        removed_item_id: before.id,
        task_id: before.taskId,
        checklist,
      })
    },
  )
}
