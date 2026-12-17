import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { contentReplayGuard, defineTool, fail, ok, once, requestIdField, TaskOut, taskIdField, WRITE, type Kit } from '../common'
import { checkFileUrl, downloadFile, FileDownloadError, fileCallLog, removeSpooled, type Downloaded } from '../file-download'
import { FileOut } from './read-task'
import { fileOf } from '../file-ref'

/**
 * attach_file: a file the person put into the ChatGPT chat becomes a file of the task (decisions 28.10).
 * ChatGPT hands such a file over as an object with a temporary download link (`_meta["openai/fileParams"]`, Apps SDK);
 * the link is fetched here by the server (file-download.ts) and the file goes the same way as an upload in the app
 * (AttachmentService.attachTaskFile), or is prepared for a new comment with attachChatFile.
 * Claude has no such mechanism: it gets attach_url from get_task instead.
 */

/**
 * The file object ChatGPT sends: all four properties are declared, only the first two are required (the Apps SDK scan
 * rejects anything else). The sender may add more properties, which are ignored.
 */
const FileParam = z.object({
  download_url: z.string().min(1).describe('Временная ссылка на файл (подставляет ChatGPT)'),
  file_id: z.string().min(1).describe('Идентификатор файла в ChatGPT (подставляет ChatGPT)'),
  mime_type: z.string().optional().describe('Тип файла, если ChatGPT его знает'),
  file_name: z.string().optional().describe('Имя файла, если ChatGPT его знает'),
})

const sizeText = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(bytes / 1024))} КБ`)
const LegacyFile = FileOut.omit({ source: true, comment_id: true })
const LegacyFileReceipt = z.union([
  z.strictObject({ file: LegacyFile, task: TaskOut.strict(), repeated: z.literal(true) }),
  z.strictObject({ file: LegacyFile, attachment_id: z.string(), target: z.literal('comment'), prepared: z.literal(true), repeated: z.literal(true) }),
])

/** Only the two exact old success DTOs qualify; new fields, malformed payloads and safe receipts stay untouched. */
function withLegacyFileSource(result: CallToolResult): CallToolResult {
  if (result.isError) return result
  const legacy = LegacyFileReceipt.safeParse(result.structuredContent)
  return legacy.success ? { ...result, structuredContent: { ...legacy.data,
    file: { ...legacy.data.file, source: 'prepared' in legacy.data ? 'comment' : 'task', comment_id: null },
  } } : result
}

export function registerFileTools(server: McpServer, kit: Kit): void {
  const { ctx, load, nameOf, toDto, attachUrl } = kit
  const { actor, services } = ctx

  defineTool(
    server,
    kit,
    'attach_file',
    {
      title: 'Приложить файл к задаче',
      description:
        'Прикладывает к задаче файл, который пользователь прислал в этот чат: как «Прикрепить» в окне задачи, с теми же правилами — файл видят все, кто видит задачу, ' +
        'не больше 25 МБ, в завершённую задачу нельзя; приложенный файл засчитывается для задач с «нужен документ», в истории будет «через ChatGPT». ' +
        'По умолчанию target=task. С target=comment файл только подготавливается для нового комментария задачи: ответ вернёт attachment_id; ' +
        'комментарий ещё не отправлен, файл пока доступен только загрузившему и не засчитывается как обязательный документ. Подготовленный файл хранится 24 часа. ' +
        'В file ничего не придумывай: его подставляет ChatGPT из файла, приложенного пользователем; если файла в чате нет — не вызывай, а дай пользователю attach_url из get_task. ' +
        'Если вызов отклонён из-за file (например, мобильное приложение вместо файла прислало строку) или файл не скачался, — дай пользователю attach_url. ' +
        'Повтор после обрыва связи — с тем же request_id: второго файла не будет.',
      input: {
        task_id: taskIdField,
        file: FileParam.describe('Файл из чата (его подставляет ChatGPT)'),
        target: z.enum(['task', 'comment']).optional().describe('task (по умолчанию) — файл задачи; comment — подготовка файла нового комментария'),
        request_id: requestIdField,
      },
      output: {
        file: FileOut,
        task: TaskOut.optional(),
        attachment_id: z.string().optional().describe('ID подготовленного файла комментария'),
        target: z.literal('comment').optional(),
        prepared: z.literal(true).optional().describe('Файл подготовлен, комментарий ещё не отправлен'),
      },
      annotations: WRITE,
      meta: { 'openai/fileParams': ['file'] },
    },
    ({ task_id, file, target = 'task', request_id }) =>
      once(kit, 'attach_file', request_id, async () => {
        // Rights first: nobody downloads anything for a task they may not add files to (404 / 403 come from the service).
        if (target === 'comment') await services.attachments.assertCanUploadToChat(actor, task_id, ctx.db, { taskOnly: true })
        else await services.attachments.assertCanUpload(actor, task_id)

        const toApp = `Дайте пользователю ссылку ${attachUrl(task_id)}: задача откроется на блоке файлов, там нужно нажать «Прикрепить».`
        const details = { attach_url: attachUrl(task_id) }
        const link = checkFileUrl(file.download_url, ctx.fileHosts)
        // The host of every call, without the path and the signature: if OpenAI serves files from another one it shows here.
        ctx.logInfo({ ...fileCallLog(link), userId: actor.id }, 'MCP attach_file')
        if (!link.ok) {
          const why =
            link.problem === 'not_https'
              ? 'ссылка на файл не https, такие не скачиваются.'
              : link.problem === 'host_not_allowed'
                ? `файловый сервер ${link.host} не входит в разрешённые (настройка MCP_FILE_HOSTS).`
                : 'ссылка на файл неверна.'
          return fail(`Файл не приложен: ${why} ${toApp}`, { code: 'file_url_refused', category: 'validation', field: 'file', details })
        }

        let downloaded: Downloaded | undefined
        try {
          try {
            downloaded = await downloadFile(link.url)
          } catch (error) {
            if (!(error instanceof FileDownloadError)) throw error
            ctx.logInfo({ fileHost: link.host, reason: error.reason, status: error.status }, 'MCP attach_file: download failed')
            switch (error.reason) {
              case 'too_large':
                return fail('Файл не приложен: он больше 25 МБ, а больше не принимается ни здесь, ни в приложении. Попросите пользователя уменьшить файл или разбить его на части.', {
                  code: 'file_too_large',
                  category: 'rule',
                  field: 'file',
                })
              case 'redirect':
                return fail(`Файл не приложен: файловый сервер переадресовал на другой адрес, по такому не скачиваем. ${toApp}`, {
                  code: 'file_url_refused',
                  category: 'validation',
                  field: 'file',
                  details,
                })
              case 'status':
                return fail(
                  `Файл не приложен: файловый сервер ответил ${error.status}, ссылка могла устареть (она живёт несколько минут). Попросите пользователя прислать файл в чат ещё раз; ${toApp}`,
                  { code: 'file_download_failed', category: 'conflict', field: 'file', details },
                )
              default:
                return fail(`Файл не приложен: не удалось скачать (${error.message}). Можно повторить позже. ${toApp}`, {
                  code: 'file_download_failed',
                  category: 'internal',
                  retryable: true,
                  details,
                })
            }
          }
          const hints = {
            fileName: file.file_name ?? downloaded.fileName,
            claimedMime: file.mime_type ?? downloaded.contentType,
          }
          const dto = target === 'comment'
            ? await services.attachments.attachChatFile(actor, task_id, downloaded.spooled, hints, { taskOnly: true })
            : await services.attachments.attachTaskFile(actor, task_id, downloaded.spooled, hints)
          const dir = await load()
          const fileRef = fileOf(dto, (userId) => nameOf(dir, userId))
          if (target === 'comment') {
            return ok(`Файл «${dto.fileName}» (${sizeText(dto.sizeBytes)}) подготовлен, комментарий ещё не отправлен. attachment_id ${dto.id}.`, {
              file: fileRef, attachment_id: dto.id, target: 'comment', prepared: true,
            })
          }
          const { task } = await services.tasks.details(actor, task_id)
          const document = task.requiresDocument ? ' Документ приложен: задачу можно завершать.' : ''
          return ok(`Файл «${dto.fileName}» (${sizeText(dto.sizeBytes)}) приложен к задаче «${task.title}» (${task.id}), id файла ${dto.id}.${document}`, {
            file: fileRef,
            task: toDto(dir, task),
          })
        } finally {
          await removeSpooled(downloaded?.spooled)
        }
      }, { checkReplay: contentReplayGuard(kit) }).then(withLegacyFileSource),
  )
}
