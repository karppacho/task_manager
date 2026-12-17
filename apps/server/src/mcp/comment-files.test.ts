import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AttachmentDto, MessageDto } from '@task-manager/shared/model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { attachments, mcpRequests, messages } from '../db/schema'
import { ChatService } from '../modules/chats/service'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import type { FileRef } from './file-ref'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

const STORAGE_DIR = mkdtempSync(join(tmpdir(), 'tm-mcp-comment-files-'))
const BYTES = Buffer.from('Synthetic comment attachment')
afterAll(() => rmSync(STORAGE_DIR, { recursive: true, force: true }))

describe.skipIf(!TEST_DATABASE_URL)('MCP prepared comment files and task file list parity', { timeout: 30_000 }, () => {
  const mcp = useMcp({ FILE_STORAGE_DIR: STORAGE_DIR })
  const { chatgpt, tool } = mcp
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  const success = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const refusal = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    return result.structuredContent!
  }
  async function task(extra: Record<string, unknown> = {}) {
    return success(await tool('m1', 'create_task', { title: `Comment files ${randomUUID()}`, responsible: 'e1', coexecutors: ['e2'], due_date: TOMORROW, ...extra })).task as { id: string }
  }
  async function prepare(taskId: string, who: Person = 'e1', target = 'comment', requestId = randomUUID()) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(BYTES, { headers: { 'content-type': 'text/plain' } })))
    const result = success(await chatgpt.tool(who, 'attach_file', {
      task_id: taskId, target, request_id: requestId,
      file: { download_url: 'https://files.oaiusercontent.com/synthetic.txt', file_id: randomUUID(), file_name: `synthetic-${randomUUID()}.txt` },
    }))
    return result.file.id as string
  }
  async function send(taskId: string, files: string[], who: Person = 'e1', body = 'Синтетический комментарий', requestId = randomUUID()) {
    return chatgpt.tool(who, 'add_comment', { task_id: taskId, text: body, attachment_ids: files, request_id: requestId })
  }
  const rows = (taskId: string) => db().select().from(messages).where(eq(messages.taskId, taskId))
  const fileRows = (fileIds: string[]) => db().select().from(attachments).where(inArray(attachments.id, fileIds))
  async function list(taskId: string, who: Person = 'm1'): Promise<AttachmentDto[]> {
    const result = await mcp.company.call(who, 'GET', `/api/tasks/${taskId}/attachments`)
    expect(result.statusCode, result.body).toBe(200)
    return result.json()
  }

  it('publishes prepared refs, attaches atomically in selection order, replays once, and preserves the document rule', async () => {
    const t = await task({ requires_document: true })
    success(await tool('e1', 'accept_task', { task_id: t.id }))
    const a = await prepare(t.id), b = await prepare(t.id)
    expect(await list(t.id)).toEqual([])
    const key = randomUUID()
    const first = await send(t.id, [b, a, b], 'e1', 'Файлы в выбранном порядке', key)
    const comment = success(first).comment as { id: string; files: FileRef[] }
    expect(comment.files.map(file => file.id)).toEqual([b, a])
    for (const file of comment.files) {
      expect(file).toMatchObject({ source: 'comment', comment_id: comment.id, author: 'E1 Тестов' })
      expect(Object.keys(file).sort()).toEqual(['author', 'comment_id', 'created_at', 'id', 'name', 'size', 'source'])
      expect(text(first)).toContain(file.id)
    }
    expect((await fileRows([a, b])).every(file => file.messageId === comment.id && file.taskId === null)).toBe(true)
    const repeated = success(await send(t.id, [b, a, b], 'e1', 'Файлы в выбранном порядке', key))
    expect(repeated).toMatchObject({ repeated: true, comment })
    expect(await rows(t.id)).toHaveLength(1)
    expect(await fileRows([a, b])).toHaveLength(2)
    const page = (await mcp.company.call('m1', 'GET', `/api/chats/${t.id}/messages`)).json<{ messages: MessageDto[] }>()
    expect(page.messages.find(message => message.id === comment.id)!.attachments.map(file => file.id)).toEqual([b, a])
    const apiList = await list(t.id)
    expect(apiList.map(file => file.id).sort()).toEqual([a, b].sort())
    expect(apiList.every(file => file.messageId === comment.id)).toBe(true)
    for (const name of ['get_task', 'list_comments']) {
      const result = await tool('m1', name, { task_id: t.id })
      const shown = success(result).comments.find((item: { id: string }) => item.id === comment.id)
      expect(shown.files).toEqual(comment.files)
      expect(text(result)).toContain(a)
      expect(text(result)).toContain(b)
    }
    const card = success(await tool('e1', 'get_task', { task_id: t.id }))
    expect(card.files).toEqual(expect.arrayContaining(comment.files))
    expect(card.task.attachment_count).toBe(0)
    expect(refusal(await tool('e1', 'change_status', { task_id: t.id, status: 'done' })).code).toBe('document_required')
  })

  it.each(['foreign', 'other_task', 'already_sent', 'task_file'] as const)('rolls the entire message back for one %s attachment, matching the API', async (kind) => {
    const t = await task(), valid = await prepare(t.id)
    const bad = kind === 'foreign' ? await prepare(t.id, 'e2')
      : kind === 'other_task' ? await prepare((await task()).id)
        : await prepare(t.id, 'e1', kind === 'task_file' ? 'task' : 'comment')
    if (kind === 'already_sent') success(await send(t.id, [bad]))
    const before = await rows(t.id)
    expect(refusal(await send(t.id, [valid, bad])).code).toBe('validation')
    const api = await mcp.company.call('e1', 'POST', `/api/chats/${t.id}/messages`, { body: 'Same invalid files', attachmentIds: [valid, bad] })
    expect(api.statusCode, api.body).toBe(400)
    expect(await rows(t.id)).toHaveLength(before.length)
    expect((await fileRows([valid]))[0]!.messageId).toBeNull()
  })

  it('uses the existing MessageInput rules for file-only, empty, malformed and excessive inputs', async () => {
    const t = await task(), file = await prepare(t.id)
    const posted = success(await send(t.id, [file], 'e1', ''))
    expect(posted.comment).toMatchObject({ text: '', files: [{ id: file }] })
    for (const args of [
      { text: '', attachment_ids: [] }, { text: '  ' },
      { text: 'x', attachment_ids: ['bad-id'] },
      { text: 'x', attachment_ids: Array.from({ length: 11 }, () => randomUUID()) },
      { attachment_ids: [randomUUID()] },
    ]) expect(refusal(await tool('e1', 'add_comment', { task_id: t.id, ...args })).code).toBe('validation')
    expect(await rows(t.id)).toHaveLength(1)
  })

  it('retains a safe full MCP receipt when the response fails after COMMIT, without posting twice', async () => {
    const t = await task(), file = await prepare(t.id), key = randomUUID()
    const original = ChatService.prototype.postToTask
    vi.spyOn(ChatService.prototype, 'postToTask').mockImplementationOnce(async function (this: ChatService, ...args) {
      await original.apply(this, args)
      throw Error('response failure after comment COMMIT')
    })
    expect(refusal(await send(t.id, [file], 'e1', 'COMMIT happened', key)).code).toBe('internal')
    const replay = await send(t.id, [file], 'e1', 'COMMIT happened', key)
    expect(success(replay)).toEqual({ repeated: true })
    expect(ChatService.prototype.postToTask).toHaveBeenCalledTimes(1)
    expect(await rows(t.id)).toHaveLength(1)
    const [row] = await rows(t.id)
    expect((await fileRows([file]))[0]!.messageId).toBe(row!.id)
    const [receipt] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key)))
    expect(receipt!.executedAt).not.toBeNull()
    expect(receipt!.taskIds).toContain(t.id)
  })

  it.each(['comment', 'task_file', 'prepared_file'] as const)('upgrades only the outbound legacy %s success DTO on replay, without changing its stored receipt', async (kind) => {
    const t = await task(), key = randomUUID()
    if (kind === 'comment') success(await send(t.id, [], 'e1', 'Legacy text-only comment', key))
    else await prepare(t.id, 'e1', kind === 'task_file' ? 'task' : 'comment', key)
    const condition = and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key))
    const [receipt] = await db().select().from(mcpRequests).where(condition)
    const legacy = structuredClone(receipt!.result) as unknown as ToolResult
    if (kind === 'comment') delete legacy.structuredContent!.comment.files
    else {
      delete legacy.structuredContent!.file.source
      delete legacy.structuredContent!.file.comment_id
    }
    await db().update(mcpRequests).set({ result: legacy as unknown as Record<string, unknown> }).where(condition)
    const network = vi.fn(() => { throw Error('A replay must not download') })
    vi.stubGlobal('fetch', network)
    const replay = kind === 'comment'
      ? await send(t.id, [], 'e1', 'Legacy text-only comment', key)
      : await chatgpt.tool('e1', 'attach_file', { task_id: t.id, target: kind === 'task_file' ? 'task' : 'comment', request_id: key,
        file: { download_url: 'https://files.oaiusercontent.com/new-link.txt', file_id: 'same-file' } })
    const shown = success(replay)
    expect(shown.repeated).toBe(true)
    if (kind === 'comment') {
      expect(shown.comment.files).toEqual([])
      expect(await rows(t.id)).toHaveLength(1)
    } else {
      expect(shown.file).toMatchObject({ source: kind === 'task_file' ? 'task' : 'comment', comment_id: null })
      expect(await db().select().from(attachments).where(eq(attachments.id, shown.file.id))).toHaveLength(1)
    }
    expect(network).not.toHaveBeenCalled()
    expect((await db().select().from(mcpRequests).where(condition))[0]!.result).toEqual(legacy)
  })

  it.each(['comment_unknown', 'file_unknown', 'file_partial'] as const)('does not enrich or accept an unrecognized legacy receipt: %s', async (kind) => {
    const t = await task(), key = randomUUID()
    if (kind === 'comment_unknown') success(await send(t.id, [], 'e1', 'Malformed legacy', key))
    else await prepare(t.id, 'e1', 'comment', key)
    const condition = and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key))
    const [receipt] = await db().select().from(mcpRequests).where(condition)
    const malformed = structuredClone(receipt!.result) as unknown as ToolResult
    if (kind === 'comment_unknown') {
      delete malformed.structuredContent!.comment.files
      malformed.structuredContent!.comment.unknown = 'unexpected'
    } else {
      if (kind === 'file_unknown') delete malformed.structuredContent!.file.source
      delete malformed.structuredContent!.file.comment_id
      if (kind === 'file_unknown') malformed.structuredContent!.unknown = 'unexpected'
    }
    await db().update(mcpRequests).set({ result: malformed as unknown as Record<string, unknown> }).where(condition)
    const network = vi.fn(() => { throw Error('A replay must not download') })
    vi.stubGlobal('fetch', network)
    const replay = kind === 'comment_unknown' ? await send(t.id, [], 'e1', 'Malformed legacy', key)
      : await chatgpt.tool('e1', 'attach_file', { task_id: t.id, target: 'comment', request_id: key,
        file: { download_url: 'https://files.oaiusercontent.com/new-link.txt', file_id: 'same-file' } })
    expect(refusal(replay).code).toBe('internal')
    expect(network).not.toHaveBeenCalled()
    expect((await db().select().from(mcpRequests).where(condition))[0]!.result).toEqual(malformed)
    expect(await rows(t.id)).toHaveLength(kind === 'comment_unknown' ? 1 : 0)
  })

  it('rolls files, message and durable receipt back on a DB fault, then lets the same request succeed once', async () => {
    const t = await task(), file = await prepare(t.id), key = randomUUID()
    await db().execute(sql`create function reject_comment_file_order() returns trigger language plpgsql as $$
      begin raise exception 'synthetic attachment order failure'; end; $$`)
    await db().execute(sql`create trigger reject_comment_file_order before update on messages
      for each row when (new.payload ? 'attachment_order') execute function reject_comment_file_order()`)
    try {
      expect(refusal(await send(t.id, [file], 'e1', 'Rollback', key)).code).toBe('internal')
    } finally {
      await db().execute(sql`drop trigger reject_comment_file_order on messages`)
      await db().execute(sql`drop function reject_comment_file_order()`)
    }
    expect(await rows(t.id)).toHaveLength(0)
    expect((await fileRows([file]))[0]!.messageId).toBeNull()
    expect(await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key)))).toEqual([])
    const posted = success(await send(t.id, [file], 'e1', 'Rollback', key))
    expect(success(await send(t.id, [file], 'e1', 'Rollback', key))).toMatchObject({ repeated: true, comment: posted.comment })
    expect(await rows(t.id)).toHaveLength(1)
  })

  it('lists only task files and posted undeleted task comments, with stable ordering and no duplicates', async () => {
    const t = await task(), other = await task()
    const taskFile = await prepare(t.id, 'e1', 'task'), postedFile = await prepare(t.id), stagedFile = await prepare(t.id)
    const deletedFile = await prepare(t.id), otherFile = await prepare(other.id)
    const posted = success(await send(t.id, [postedFile])).comment
    const deleted = success(await send(t.id, [deletedFile])).comment
    success(await send(other.id, [otherFile]))
    success(await tool('e1', 'delete_comment', { comment_id: deleted.id }))
    const [general] = await db().insert(messages).values({ authorId: ids().e1, body: 'General synthetic file' }).returning()
    await db().insert(attachments).values({ messageId: general!.id, chatKey: 'general', storageKey: `synthetic-general/${randomUUID()}`, uploadedBy: ids().e1, fileName: 'general.txt', mime: 'text/plain', sizeBytes: 1 })
    const sameTime = new Date('2026-11-10T12:00:00Z')
    await db().update(attachments).set({ createdAt: sameTime }).where(inArray(attachments.id, [taskFile, postedFile]))
    const expected = [taskFile, postedFile].sort().reverse()
    expect((await list(t.id)).map(file => file.id)).toEqual(expected)
    expect((await list(t.id)).map(file => file.id)).toEqual(expected)
    const card = success(await tool('m1', 'get_task', { task_id: t.id }))
    expect(card.files.map((file: FileRef) => file.id)).toEqual(expected)
    expect(card.files).toContainEqual(expect.objectContaining({ id: taskFile, source: 'task', comment_id: null }))
    expect(card.files).toContainEqual(expect.objectContaining({ id: postedFile, source: 'comment', comment_id: posted.id }))
    expect((await fileRows([stagedFile]))[0]!.messageId).toBeNull()
    expect((await mcp.company.call('e1', 'GET', `/api/attachments/${deletedFile}`)).statusCode).toBe(404)
    expect((await mcp.company.call('e3', 'GET', `/api/tasks/${t.id}/attachments`)).statusCode).toBe(404)
    expect(refusal(await tool('e3', 'get_task', { task_id: t.id })).code).toBe('not_found')
    expect(card.task.attachment_count).toBe(1)
  })

  it('keeps text-only edit semantics and makes a sent file disappear with its deleted comment', async () => {
    const t = await task(), file = await prepare(t.id), staged = await prepare(t.id)
    const comment = success(await send(t.id, [file])).comment
    const edited = success(await tool('e1', 'edit_comment', { comment_id: comment.id, text: 'Исправлен только текст', attachment_ids: [staged] })).comment
    expect(edited.files).toEqual(comment.files)
    expect((await fileRows([staged]))[0]!.messageId).toBeNull()
    expect((await mcp.company.call('e1', 'DELETE', `/api/attachments/${file}`)).statusCode).toBe(403)
    expect((await list(t.id)).map(item => item.id)).toEqual([file])
    success(await tool('e1', 'delete_comment', { comment_id: comment.id }))
    expect(await list(t.id)).toEqual([])
    expect(success(await tool('m1', 'list_comments', { task_id: t.id })).comments).toEqual([])
    expect((await mcp.company.call('e1', 'GET', `/api/attachments/${file}`)).statusCode).toBe(404)
  })

  it('allows an observer to prepare/post/read comment files, but preserves task-file guards and revokes access on removal', async () => {
    const t = await task()
    const observed = await mcp.company.call('o', 'PUT', `/api/tasks/${t.id}/observers`, { userIds: [ids().e3] })
    expect(observed.statusCode, observed.body).toBe(200)
    const file = await prepare(t.id, 'e3')
    const posted = success(await send(t.id, [file], 'e3')).comment
    expect((await list(t.id, 'e3')).map(item => item.id)).toEqual([file])
    expect(success(await tool('e3', 'list_comments', { task_id: t.id })).comments[0].files).toEqual(posted.files)
    expect(refusal(await chatgpt.tool('e3', 'attach_file', { task_id: t.id, target: 'task', file: { download_url: 'https://files.oaiusercontent.com/synthetic.txt', file_id: 'file' } })).code).toBe('forbidden')
    expect((await mcp.company.call('e3', 'DELETE', `/api/attachments/${file}`)).statusCode).toBe(403)
    expect((await mcp.company.call('o', 'PUT', `/api/tasks/${t.id}/observers`, { userIds: [] })).statusCode).toBe(200)
    expect((await mcp.company.call('e3', 'GET', `/api/attachments/${file}`)).statusCode).toBe(404)
    expect((await mcp.company.call('e3', 'GET', `/api/tasks/${t.id}/attachments`)).statusCode).toBe(404)
    expect(refusal(await tool('e3', 'list_comments', { task_id: t.id })).code).toBe('not_found')
    expect(refusal(await send(t.id, [], 'e3')).code).toBe('not_found')
  })
})
