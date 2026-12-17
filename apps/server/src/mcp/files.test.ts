import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq, or } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { attachments, mcpRequests, messages, taskEvents, tasks } from '../db/schema'
import { AttachmentService } from '../modules/attachments/service'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

vi.setConfig({ hookTimeout: 60_000 })

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
const STORAGE_DIR = mkdtempSync(join(tmpdir(), 'tm-mcp-files-'))
afterAll(() => rmSync(STORAGE_DIR, { recursive: true, force: true }))

const LINK = 'https://files.oaiusercontent.com/file-abc/photo.png?se=2026-10-28T10%3A00%3A00Z&sig=SECRET'

/** The file object as ChatGPT sends it. */
const fileParam = (over: Record<string, unknown> = {}) => ({
  download_url: LINK,
  file_id: 'file-abc',
  mime_type: 'image/png',
  file_name: 'фото.png',
  ...over,
})

// Rights: o → d1 → m1 → e1, e2; o → d2 → m2 → e3 (src/test/company.ts).
describe.skipIf(!TEST_DATABASE_URL)('attach_file: a file from the ChatGPT chat becomes a file of the task', { timeout: 30_000 }, () => {
  const mcp = useMcp({ FILE_STORAGE_DIR: STORAGE_DIR })
  const { tool, chatgpt } = mcp
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids

  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  /** The network is a stand-in: what the file server of OpenAI would answer. */
  const serve = (handler: (url: URL, init: RequestInit | undefined) => Response | Promise<Response> = () => new Response(PNG, { headers: { 'content-type': 'image/png' } })) => {
    const mock = vi.fn(async (input: unknown, init?: RequestInit) => handler(new URL(String(input)), init))
    vi.stubGlobal('fetch', mock)
    return mock
  }

  async function newTask(args: Record<string, unknown> = {}) {
    const result = await tool('m1', 'create_task', { title: 'Файлы', responsible: 'e1', due_date: TOMORROW, ...args })
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!.task as { id: string; url: string }
  }
  const filesOf = (taskId: string) => db().select().from(attachments).where(eq(attachments.taskId, taskId))
  const allFilesOf = (taskId: string) => db().select().from(attachments).where(or(eq(attachments.taskId, taskId), eq(attachments.chatKey, taskId)))
  const acceptResult = async (taskId: string) => {
    const details = (await mcp.company.call('m1', 'GET', `/api/tasks/${taskId}`)).json()
    expect(details.task.status).toBe('review')
    expect((await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId: details.currentSubmission.eventId })).statusCode).toBe(200)
  }
  const refusal = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    return result.structuredContent!
  }

  describe('who sees the tool and how it is published', () => {
    it('adds attach_file only for the ChatGPT connection', async () => {
      const others = await mcp.tools('e1')
      expect(others.map((t) => t.name)).not.toContain('attach_file')
      const forChatGpt = await chatgpt.tools('e1')
      expect(forChatGpt.map((t) => t.name).sort()).toEqual([...others.map((t) => t.name), 'attach_file'].sort())

      // Claude (or any other client) cannot call it either.
      const called = (await mcp.rpc(mcp.access.e1, 'tools/call', { name: 'attach_file', arguments: { task_id: 'x', file: fileParam() } })).json()
      expect(called.error ?? called.result).toBeDefined()
      expect(called.result?.isError ?? true).toBe(true)
      expect(JSON.stringify(called)).toMatch(/not found|не найден/i)
    })

    it('declares the file the way the Apps SDK wants: fileParams, four properties, two required', async () => {
      const attach = (await chatgpt.tools('e1')).find((t) => t.name === 'attach_file')!
      expect(attach._meta).toEqual({ 'openai/fileParams': ['file'] })
      const file = attach.inputSchema.properties.file
      expect(Object.keys(file.properties).sort()).toEqual(['download_url', 'file_id', 'file_name', 'mime_type'])
      expect(file.required.sort()).toEqual(['download_url', 'file_id'])
      expect(file.properties.download_url.type).toBe('string')
      expect(attach.inputSchema.required).toEqual(expect.arrayContaining(['task_id', 'file']))
      expect(attach.inputSchema.required).not.toContain('request_id')
      expect(attach.inputSchema.required).not.toContain('target')
      expect(attach.inputSchema.properties.target.enum).toEqual(['task', 'comment'])
      expect(attach.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false })
      expect(attach.outputSchema).toBeDefined()
      expect(attach.description).toMatch(/[а-яё]/i)
    })
  })

  describe('the way of an upload in the app', () => {
    it('downloads the file from the allowed host and stores it as a file of the task, with the event «через ChatGPT»', async () => {
      const task = await newTask()
      const mock = serve()
      const result = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, file: fileParam() })
      expect(result.isError, text(result)).toBeUndefined()

      // One download, of the very link, never following a redirect.
      expect(mock).toHaveBeenCalledTimes(1)
      expect(String(mock.mock.calls[0]![0])).toBe(LINK)
      expect(mock.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' })

      const [row] = await filesOf(task.id)
      expect(row).toMatchObject({ fileName: 'фото.png', sizeBytes: PNG.length, mime: 'image/png', uploadedBy: ids().e1 })
      expect(result.structuredContent!.file).toEqual({ id: row!.id, name: 'фото.png', size: PNG.length, created_at: expect.any(String), author: 'E1 Тестов', source: 'task', comment_id: null })
      expect(result.structuredContent!.task).toMatchObject({ id: task.id, attachment_count: 1 })
      expect(text(result)).toContain(`id файла ${row!.id}`)

      // The same file as after an upload in the app: the web API serves exactly these bytes.
      const served = await mcp.company.call('e1', 'GET', `/api/attachments/${row!.id}`)
      expect(served.statusCode).toBe(200)
      expect(served.rawPayload.equals(PNG)).toBe(true)
      expect(served.headers['content-type']).toContain('image/png')
      expect((await mcp.company.call('e1', 'GET', `/api/tasks/${task.id}/attachments`)).json()).toHaveLength(1)

      // The event of the history, with the assistant's name.
      const [event] = await db()
        .select()
        .from(taskEvents)
        .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'attachment_added')))
      expect(event).toMatchObject({ actorId: ids().e1 })
      expect(event!.payload).toMatchObject({ attachmentId: row!.id, fileName: 'фото.png', sizeBytes: PNG.length, via: 'ChatGPT' })

      // The history of the task says who attached what, and through which assistant.
      const history = await tool('m1', 'get_history', { task_id: task.id })
      const entry = history.structuredContent!.events.find((candidate: { type: string }) => candidate.type === 'attachment_added')
      expect(entry).toMatchObject({ actor: 'E1 Тестов', action: 'приложил(а) файл', via: 'ChatGPT', details: { file: 'фото.png' } })
      expect(text(history)).toContain('приложил(а) файл: файл «фото.png» (через ChatGPT)')

      // The card shows it to everyone.
      const card = await tool('m1', 'get_task', { task_id: task.id })
      expect(card.structuredContent!.files).toHaveLength(1)
      expect(card.structuredContent!.task.attachment_count).toBe(1)
      expect(text(card)).toContain('фото.png')
    })

    it('takes the type from the bytes, and the name from the file server when ChatGPT sent none', async () => {
      const task = await newTask()
      serve(() => new Response('<!doctype html><script>alert(1)</script>', { headers: { 'content-type': 'image/png', 'content-disposition': `attachment; filename*=UTF-8''%D0%B0%D0%BA%D1%82.html` } }))
      const result = await chatgpt.tool('e1', 'attach_file', {
        task_id: task.id,
        file: { download_url: 'https://sdmntprcentralus.oaiusercontent.com/files/x', file_id: 'file-1' },
      })
      expect(result.isError, text(result)).toBeUndefined()
      const [row] = await filesOf(task.id)
      // A page claiming to be an image is not stored as one: it stays a download.
      expect(row).toMatchObject({ fileName: 'акт.html', mime: 'application/octet-stream' })
      const served = await mcp.company.call('e1', 'GET', `/api/attachments/${row!.id}`)
      expect(served.headers['content-disposition']).toContain('attachment')
    })

    it('counts for «Нужен документ»: a task that could not be finished can be after the file', async () => {
      const task = await newTask({ title: 'Акт приёмки', requires_document: true })
      await tool('e1', 'accept_task', { task_id: task.id })
      const blocked = refusal(await chatgpt.tool('e1', 'change_status', { task_id: task.id, status: 'done' }))
      expect(blocked).toMatchObject({ code: 'document_required', details: { attach_url: `https://tasks.example.test/?task=${task.id}&attach=1` } })
      // ChatGPT is told about the tool, Claude only about the link.
      expect(blocked.message).toContain('attach_file')
      expect(refusal(await tool('e1', 'change_status', { task_id: task.id, status: 'done' })).message).not.toContain('attach_file')

      serve()
      const attached = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, file: fileParam({ file_name: 'акт.png' }) })
      expect(attached.isError, text(attached)).toBeUndefined()
      expect(text(attached)).toContain('Документ приложен')
      const done = await chatgpt.tool('e1', 'change_status', { task_id: task.id, status: 'done' })
      expect(done.isError, text(done)).toBeUndefined()
      expect(done.structuredContent!.task.status).toBe('review')
      await acceptResult(task.id)
    })

    it('gives the same file in the card of ChatGPT and a link in the card of Claude', async () => {
      const task = await newTask()
      const forClaude = await tool('e1', 'get_task', { task_id: task.id })
      const forChatGpt = await chatgpt.tool('e1', 'get_task', { task_id: task.id })
      const link = `https://tasks.example.test/?task=${task.id}&attach=1`
      for (const card of [forClaude, forChatGpt]) {
        expect(card.structuredContent!.attach_url).toBe(link)
        expect(text(card)).toContain(`Приложить файл: ${link}`)
      }
      expect(text(forClaude)).not.toContain('attach_file')
      expect(text(forChatGpt)).toContain('attach_file')
    })
  })

  describe('preparing a file for a new task comment', () => {
    const preparedFor = (taskId: string) => db().select().from(attachments).where(eq(attachments.chatKey, taskId))

    it('prepares a private unsent file without a message, history or required document, and replays its ref', async () => {
      const task = await newTask({ requires_document: true })
      await tool('e1', 'accept_task', { task_id: task.id })
      const mock = serve()
      const args = { task_id: task.id, target: 'comment', file: fileParam({ mime_type: 'application/pdf' }), request_id: 'prepare-comment-file-01' }
      const result = await chatgpt.tool('e1', 'attach_file', args)
      expect(result.isError, text(result)).toBeUndefined()
      const [row] = await preparedFor(task.id)
      expect(row).toMatchObject({ taskId: null, messageId: null, chatKey: task.id, uploadedBy: ids().e1, mime: 'image/png' })
      expect(result.structuredContent).toMatchObject({ prepared: true, target: 'comment', attachment_id: row!.id, file: { id: row!.id, source: 'comment', comment_id: null } })
      expect(text(result)).toContain('подготовлен, комментарий ещё не отправлен')
      expect(result.structuredContent).not.toHaveProperty('task')
      expect(await filesOf(task.id)).toHaveLength(0)
      expect(await db().select().from(messages).where(eq(messages.taskId, task.id))).toHaveLength(0)
      expect(await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'attachment_added')))).toHaveLength(0)
      expect((await mcp.company.call('e1', 'GET', `/api/attachments/${row!.id}`)).rawPayload.equals(PNG)).toBe(true)
      expect((await mcp.company.call('m1', 'GET', `/api/attachments/${row!.id}`)).statusCode).toBe(404)
      expect(refusal(await chatgpt.tool('e1', 'change_status', { task_id: task.id, status: 'done' })).code).toBe('document_required')
      const [receipt] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, args.request_id)))
      expect(receipt!.executedAt).not.toBeNull()
      expect(receipt!.taskIds).toContain(task.id)

      const again = await chatgpt.tool('e1', 'attach_file', { ...args, file: fileParam({ download_url: `${LINK}&retry=1` }) })
      expect(again.structuredContent).toMatchObject({ repeated: true, ...result.structuredContent })
      expect(mock).toHaveBeenCalledTimes(1)
      expect(await preparedFor(task.id)).toHaveLength(1)
    })

    it('refuses inaccessible/finished tasks and general, group and direct chats before downloading', async () => {
      const task = await newTask()
      const mock = serve()
      const group = await mcp.company.call('e1', 'POST', '/api/chats', { title: 'Файлы группы', memberIds: [ids().e2] })
      expect(group.statusCode, group.body).toBe(201)
      const direct = await mcp.company.call('e1', 'POST', '/api/chats/direct', { userId: ids().e2 })
      expect(direct.statusCode, direct.body).toBe(200)
      for (const taskId of ['general', group.json().id, direct.json().id, 'не id']) {
        expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: taskId, target: 'comment', file: fileParam() })).code).toBe('not_found')
      }
      expect(refusal(await chatgpt.tool('e2', 'attach_file', { task_id: task.id, target: 'comment', file: fileParam() })).code).toBe('not_found')
      await tool('e1', 'accept_task', { task_id: task.id })
      await tool('e1', 'change_status', { task_id: task.id, status: 'done' })
      await acceptResult(task.id)
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target: 'comment', file: fileParam() })).code).toBe('forbidden')
      expect(mock).not.toHaveBeenCalled()
      expect(await preparedFor(task.id)).toHaveLength(0)
    })

    it.each(['finished', 'access_lost'] as const)('rechecks the common comment policy after download (%s) and cleans the stored object', async (change) => {
      const task = await newTask()
      serve(async () => {
        await db().update(tasks).set(change === 'finished' ? { status: 'done', completedAt: new Date() } : { responsibleId: ids().e2 }).where(eq(tasks.id, task.id))
        return new Response(PNG)
      })
      const result = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target: 'comment', file: fileParam() })
      expect(refusal(result).code).toBe(change === 'finished' ? 'forbidden' : 'not_found')
      expect(await preparedFor(task.id)).toHaveLength(0)
      expect(readdirSync(join(STORAGE_DIR, 'chats', task.id))).toEqual([])
    })

    it('returns a safe MCP replay after a postCOMMIT response failure, without downloading or preparing twice', async () => {
      const task = await newTask()
      const mock = serve()
      const key = 'prepare-comment-response-failed'
      const original = AttachmentService.prototype.attachChatFile
      vi.spyOn(AttachmentService.prototype, 'attachChatFile').mockImplementationOnce(async function (this: AttachmentService, ...args) {
        await original.apply(this, args)
        throw Error('response failed after COMMIT')
      })
      const args = { task_id: task.id, target: 'comment', file: fileParam(), request_id: key }
      expect(refusal(await chatgpt.tool('e1', 'attach_file', args)).code).toBe('internal')
      const replay = await chatgpt.tool('e1', 'attach_file', args)
      expect(replay.isError, text(replay)).toBeUndefined()
      expect(replay.structuredContent).toEqual({ repeated: true })
      expect(text(replay)).toContain('Действие выполнено раньше')
      expect(replay.structuredContent).not.toHaveProperty('attachment_id')
      expect(mock).toHaveBeenCalledTimes(1)
      expect(AttachmentService.prototype.attachChatFile).toHaveBeenCalledTimes(1)
      expect(await preparedFor(task.id)).toHaveLength(1)
      const [receipt] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key)))
      expect(receipt!.executedAt).not.toBeNull()
      expect(receipt!.taskIds).toEqual([task.id])
    })
  })

  describe.each(['task', 'comment'] as const)('the link of the file is not trusted (%s)', (target) => {
    it('downloads only from the listed hosts, over https', async () => {
      const task = await newTask()
      const mock = serve()
      const refused: [string, RegExp][] = [
        ['https://evil.example.com/photo.png', /evil\.example\.com/],
        ['https://files.oaiusercontent.com.evil.example/photo.png', /evil\.example/],
        ['https://evil-oaiusercontent.com/photo.png', /evil-oaiusercontent\.com/],
        ['https://oaiusercontent.com/photo.png', /MCP_FILE_HOSTS/],
        ['https://169.254.169.254/latest/meta-data', /169\.254\.169\.254/],
        ['http://files.oaiusercontent.com/photo.png', /не https/],
        ['https://user:pass@files.oaiusercontent.com/photo.png', /неверна/],
        ['https://files.oaiusercontent.com:8443/photo.png', /неверна/],
        ['file:///etc/passwd', /не https/],
        ['chat_upload://image_0', /неверна/],
        ['не ссылка', /неверна/],
      ]
      for (const [url, why] of refused) {
        const result = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam({ download_url: url }) })
        expect(refusal(result), url).toMatchObject({ code: 'file_url_refused', category: 'validation', field: 'file', details: { attach_url: `https://tasks.example.test/?task=${task.id}&attach=1` } })
        expect(text(result), url).toMatch(why)
        // The person gets the way through the app instead.
        expect(text(result), url).toContain('«Прикрепить»')
      }
      expect(mock).not.toHaveBeenCalled()
      expect(await allFilesOf(task.id)).toHaveLength(0)
    })

    it('does not follow a redirect', async () => {
      const task = await newTask()
      const mock = serve(() => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal' } }))
      const result = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() })
      expect(refusal(result)).toMatchObject({ code: 'file_url_refused', category: 'validation' })
      expect(text(result)).toContain('переадресовал')
      expect(mock).toHaveBeenCalledTimes(1)
      expect(await allFilesOf(task.id)).toHaveLength(0)
    })

    it('refuses a file over 25 MB, declared or not, and keeps nothing', async () => {
      const task = await newTask()
      serve(() => new Response(PNG, { headers: { 'content-length': String(26 * 1024 * 1024) } }))
      const declared = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() })
      expect(refusal(declared)).toMatchObject({ code: 'file_too_large', category: 'rule' })
      expect(text(declared)).toContain('25 МБ')

      let pulled = 0
      serve(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                pulled += 1
                controller.enqueue(new Uint8Array(1024 * 1024))
                if (pulled >= 500) controller.close()
              },
            }),
          ),
      )
      const streamed = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() })
      expect(refusal(streamed)).toMatchObject({ code: 'file_too_large' })
      expect(pulled).toBeLessThan(60)
      expect(await allFilesOf(task.id)).toHaveLength(0)
    })

    it('tells an expired link, an empty file and a lost connection apart', async () => {
      const task = await newTask()
      serve(() => new Response('expired', { status: 403 }))
      const expired = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() })
      expect(refusal(expired)).toMatchObject({ code: 'file_download_failed', category: 'conflict', retryable: false })
      expect(text(expired)).toContain('ещё раз')

      serve(() => new Response(new Uint8Array(0)))
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() }))).toMatchObject({ code: 'validation', message: 'Файл пустой' })

      serve(() => {
        throw new TypeError('fetch failed')
      })
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id, target, file: fileParam() }))).toMatchObject({ code: 'file_download_failed', category: 'internal', retryable: true })
      expect(await allFilesOf(task.id)).toHaveLength(0)
    })
  })

  describe('the rights of the app', () => {
    it('is refused before anything is downloaded: a task the person does not see, a finished task', async () => {
      const task = await newTask()
      const mock = serve()
      // e2 is not on the task and not above it: for them it does not exist.
      expect(refusal(await chatgpt.tool('e2', 'attach_file', { task_id: task.id, file: fileParam() }))).toMatchObject({ code: 'not_found', category: 'not_found' })
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: '00000000-0000-4000-8000-000000000000', file: fileParam() }))).toMatchObject({ code: 'not_found' })
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: 'не id', file: fileParam() }))).toMatchObject({ code: 'not_found' })

      await tool('e1', 'accept_task', { task_id: task.id })
      await tool('e1', 'change_status', { task_id: task.id, status: 'done' })
      await acceptResult(task.id)
      const finished = await chatgpt.tool('e1', 'attach_file', { task_id: task.id, file: fileParam() })
      expect(refusal(finished)).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(text(finished)).toContain('Задача завершена')
      expect(mock).not.toHaveBeenCalled()
      expect(await filesOf(task.id)).toHaveLength(0)
    })

    it('lets whoever sees the task attach, as in the window of the task', async () => {
      const task = await newTask()
      serve()
      for (const who of ['m1', 'd1'] as Person[]) {
        const result = await chatgpt.tool(who, 'attach_file', { task_id: task.id, file: fileParam({ file_name: `${who}.png` }) })
        expect(result.isError, `${who}: ${text(result)}`).toBeUndefined()
      }
      expect((await filesOf(task.id)).map((row) => [row.fileName, row.uploadedBy]).sort()).toEqual([
        ['d1.png', ids().d1],
        ['m1.png', ids().m1],
      ])
    })

    it('checks the arguments like the other tools', async () => {
      const mock = serve()
      const task = await newTask()
      const noFile = refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id }))
      expect(noFile).toMatchObject({ code: 'validation', field: 'file' })
      const noUrl = refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id, file: { file_id: 'f' } }))
      expect(noUrl).toMatchObject({ code: 'validation', field: 'file.download_url' })
      // The mobile ChatGPT app has sent a plain string instead of the object.
      expect(refusal(await chatgpt.tool('e1', 'attach_file', { task_id: task.id, file: 'chat_upload://image_0' }))).toMatchObject({ code: 'validation', field: 'file' })
      expect(mock).not.toHaveBeenCalled()
    })
  })

  describe('a repeat', () => {
    it('with the same request_id attaches one file, not two', async () => {
      const task = await newTask()
      const mock = serve()
      const args = { task_id: task.id, file: fileParam(), request_id: 'attach-file-0001' }
      const first = await chatgpt.tool('e1', 'attach_file', args)
      expect(first.isError, text(first)).toBeUndefined()
      // ChatGPT sends a fresh link for the same file on a retry: the key, not the link, tells it is the same call.
      const again = await chatgpt.tool('e1', 'attach_file', { ...args, file: fileParam({ download_url: `${LINK}&retry=1` }) })
      expect(again.structuredContent).toMatchObject({ repeated: true, file: first.structuredContent!.file })
      expect(text(again)).toContain('Повтор запроса')
      expect(mock).toHaveBeenCalledTimes(1)
      expect(await filesOf(task.id)).toHaveLength(1)

      // A failed call frees the key: the retry with it goes through.
      serve(() => new Response('expired', { status: 403 }))
      const other = { ...args, request_id: 'attach-file-0002' }
      expect(refusal(await chatgpt.tool('e1', 'attach_file', other)).code).toBe('file_download_failed')
      serve()
      expect((await chatgpt.tool('e1', 'attach_file', other)).isError).toBeUndefined()
      expect(await filesOf(task.id)).toHaveLength(2)

      // The key belongs to this tool.
      const reused = await chatgpt.tool('e1', 'add_comment', { task_id: task.id, text: 'x', request_id: 'attach-file-0002' })
      expect(refusal(reused).code).toBe('request_id_reused')
    })
  })
})
