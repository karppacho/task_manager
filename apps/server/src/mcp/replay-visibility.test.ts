import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { attachments, mcpRequests, messages, taskEvents } from '../db/schema'
import { TEST_DATABASE_URL } from '../test/test-db'
import { TaskService } from '../modules/tasks/service'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

vi.setConfig({ hookTimeout: 60_000 })

const STORAGE_ROOT = realpathSync(tmpdir())
const STORAGE_DIR = mkdtempSync(join(STORAGE_ROOT, 'tm-audit-mcp-replay-'))
afterAll(() => {
  const storage = realpathSync(STORAGE_DIR)
  if (dirname(storage) !== STORAGE_ROOT || !basename(storage).startsWith('tm-audit-mcp-replay-')) throw Error('Unexpected audit storage path')
  rmSync(storage, { recursive: true, force: true })
})

describe.skipIf(!TEST_DATABASE_URL)('task-content replay requires current visibility', { timeout: 30_000 }, () => {
  // useMcp creates the real app, a private migrated database and the canonical company fixture;
  // its afterAll closes the app and drops only that database, including on assertion failure.
  const mcp = useMcp({ FILE_STORAGE_DIR: STORAGE_DIR })
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  const success = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const missing = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'not_found' })
  }
  const savedRequest = async (userId: string, key: string) => {
    const [row] = await db().select().from(mcpRequests)
      .where(and(eq(mcpRequests.userId, userId), eq(mcpRequests.key, key)))
    expect(row).toBeDefined()
    expect(row!.executedAt).not.toBeNull()
    return row!
  }
  const eventsOf = (taskId: string, type: string) => db().select().from(taskEvents)
    .where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, type)))

  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('withholds a saved add_comment payload after the author loses observer access', async () => {
    const made = success(await mcp.tool('m1', 'create_task', {
      title: 'Private comment replay task', responsible: 'e1', due_date: TOMORROW,
    })).task as { id: string }
    const granted = await mcp.company.call('o', 'PUT', `/api/tasks/${made.id}/observers`, { userIds: [ids().e3] })
    expect(granted.statusCode, granted.body).toBe(200)
    const key = randomUUID()
    const secret = `Private comment payload ${randomUUID()}`
    const args = { task_id: made.id, text: secret, request_id: key }
    const first = success(await mcp.tool('e3', 'add_comment', args))
    expect(first.comment.text).toBe(secret)
    const stored = await savedRequest(ids().e3, key)
    expect(stored.taskIds).toContain(made.id)
    const alternate = success(await mcp.tool('m1', 'create_task', {
      title: 'Accessible alternate comment task', responsible: 'e3', due_date: TOMORROW,
    })).task as { id: string }
    const details = vi.spyOn(TaskService.prototype, 'details')
    expect(success(await mcp.tool('e3', 'add_comment', args))).toEqual({ ...first, repeated: true })
    expect(success(await mcp.tool('e3', 'add_comment', { ...args, task_id: alternate.id, text: 'Tampered' })))
      .toEqual({ ...first, repeated: true })
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id, made.id])
    details.mockRejectedValueOnce(new Error('Synthetic replay visibility read failure'))
    expect(success(await mcp.tool('e3', 'add_comment', args))).toEqual({ repeated: true })
    expect(success(await mcp.tool('e3', 'add_comment', args))).toEqual({ ...first, repeated: true })

    const revoked = await mcp.company.call('o', 'PUT', `/api/tasks/${made.id}/observers`, { userIds: [] })
    expect(revoked.statusCode, revoked.body).toBe(200)
    missing(await mcp.tool('e3', 'get_task', { task_id: made.id }))
    missing(await mcp.tool('e3', 'list_comments', { task_id: made.id }))
    missing(await mcp.tool('e3', 'add_comment', { ...args, request_id: randomUUID() }))

    details.mockClear()
    const replay = await mcp.tool('e3', 'add_comment', args)
    const tampered = await mcp.tool('e3', 'add_comment', { ...args, task_id: alternate.id, text: 'Tampered' })
    expect(success(tampered)).toEqual({ repeated: true })
    expect(JSON.stringify(tampered)).not.toContain(secret)
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id, made.id])
    // Prove that the original operation remains executed once before checking confidentiality.
    expect(await db().select().from(messages).where(eq(messages.taskId, made.id))).toHaveLength(1)
    expect(await db().select().from(messages).where(eq(messages.taskId, alternate.id))).toHaveLength(0)
    expect(await eventsOf(made.id, 'task_commented')).toHaveLength(1)
    const kept = await savedRequest(ids().e3, key)
    expect(kept.executedAt).toEqual(stored.executedAt)
    expect(kept.result).toEqual(stored.result)

    expect.soft(success(replay)).toEqual({ repeated: true })
    expect.soft(JSON.stringify(replay)).not.toContain(secret)
    expect.soft(JSON.stringify(replay)).not.toContain(made.id)
    expect.soft(JSON.stringify(replay)).not.toContain(first.comment.id)
  })

  it('withholds a saved attach_file TaskOut after responsibility moves to another employee', async () => {
    const secret = `Private task description ${randomUUID()}`
    const made = success(await mcp.tool('m1', 'create_task', {
      title: 'Private file replay task', description: secret, responsible: 'e1', due_date: TOMORROW,
    })).task as { id: string }
    const network = vi.fn(async () => new Response(Buffer.from('Synthetic audit file'), {
      headers: { 'content-type': 'text/plain' },
    }))
    vi.stubGlobal('fetch', network)
    const key = randomUUID()
    const args = {
      task_id: made.id, target: 'task', request_id: key,
      file: { download_url: 'https://files.oaiusercontent.com/audit.txt', file_id: randomUUID(), file_name: 'audit.txt' },
    }
    const first = success(await mcp.chatgpt.tool('e1', 'attach_file', args))
    expect(first.task.description).toBe(secret)
    expect(network).toHaveBeenCalledTimes(1)
    const stored = await savedRequest(ids().e1, key)
    expect(stored.taskIds).toContain(made.id)
    const alternate = success(await mcp.tool('m1', 'create_task', {
      title: 'Accessible alternate file task', responsible: 'e1', due_date: TOMORROW,
    })).task as { id: string }
    const details = vi.spyOn(TaskService.prototype, 'details')
    expect(success(await mcp.chatgpt.tool('e1', 'attach_file', args))).toEqual({ ...first, repeated: true })
    expect(success(await mcp.chatgpt.tool('e1', 'attach_file', { ...args, task_id: alternate.id })))
      .toEqual({ ...first, repeated: true })
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id, made.id])
    details.mockRejectedValueOnce(new Error('Synthetic replay visibility read failure'))
    expect(success(await mcp.chatgpt.tool('e1', 'attach_file', args))).toEqual({ repeated: true })
    expect(success(await mcp.chatgpt.tool('e1', 'attach_file', args))).toEqual({ ...first, repeated: true })

    const changed = await mcp.company.call('m1', 'PATCH', `/api/tasks/${made.id}`, { responsibleId: ids().e2 })
    expect(changed.statusCode, changed.body).toBe(200)
    missing(await mcp.tool('e1', 'get_task', { task_id: made.id }))
    missing(await mcp.chatgpt.tool('e1', 'attach_file', { ...args, request_id: randomUUID() }))
    details.mockClear()
    const replay = await mcp.chatgpt.tool('e1', 'attach_file', args)
    const tampered = await mcp.chatgpt.tool('e1', 'attach_file', { ...args, task_id: alternate.id })
    expect(success(tampered)).toEqual({ repeated: true })
    expect(JSON.stringify(tampered)).not.toContain(secret)
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id, made.id])

    expect(network).toHaveBeenCalledTimes(1)
    expect(await db().select().from(attachments).where(eq(attachments.taskId, made.id))).toHaveLength(1)
    expect(await db().select().from(attachments).where(eq(attachments.taskId, alternate.id))).toHaveLength(0)
    expect(await eventsOf(made.id, 'attachment_added')).toHaveLength(1)
    const kept = await savedRequest(ids().e1, key)
    expect(kept.executedAt).toEqual(stored.executedAt)
    expect(kept.result).toEqual(stored.result)

    expect.soft(success(replay)).toEqual({ repeated: true })
    expect.soft(JSON.stringify(replay)).not.toContain(secret)
    expect.soft(JSON.stringify(replay)).not.toContain(made.id)
    expect.soft(JSON.stringify(replay)).not.toContain(first.file.id)
  })

  it('replays prepared comment files by stored task IDs and withholds them after access is revoked', async () => {
    const made = success(await mcp.tool('m1', 'create_task', {
      title: 'Prepared comment file replay', responsible: 'e1', due_date: TOMORROW,
    })).task as { id: string }
    const alternate = success(await mcp.tool('m1', 'create_task', {
      title: 'Accessible alternate prepared task', responsible: 'e1', due_date: TOMORROW,
    })).task as { id: string }
    const network = vi.fn(async () => new Response(Buffer.from('Synthetic prepared file'), { headers: { 'content-type': 'text/plain' } }))
    vi.stubGlobal('fetch', network)
    const key = randomUUID()
    const args = { task_id: made.id, target: 'comment', request_id: key,
      file: { download_url: 'https://files.oaiusercontent.com/prepared.txt', file_id: randomUUID(), file_name: 'prepared.txt' } }
    const first = success(await mcp.chatgpt.tool('e1', 'attach_file', args))
    expect(first).toMatchObject({ target: 'comment', prepared: true, attachment_id: first.file.id })
    expect(first).not.toHaveProperty('task')
    const stored = await savedRequest(ids().e1, key)
    expect(stored.taskIds).toContain(made.id)
    const details = vi.spyOn(TaskService.prototype, 'details')
    expect(success(await mcp.chatgpt.tool('e1', 'attach_file', { ...args, task_id: alternate.id })))
      .toEqual({ ...first, repeated: true })
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id])
    const changed = await mcp.company.call('m1', 'PATCH', `/api/tasks/${made.id}`, { responsibleId: ids().e2 })
    expect(changed.statusCode, changed.body).toBe(200)
    details.mockClear()
    const replay = await mcp.chatgpt.tool('e1', 'attach_file', { ...args, task_id: alternate.id })
    expect(success(replay)).toEqual({ repeated: true })
    expect(JSON.stringify(replay)).not.toContain(first.file.id)
    expect(JSON.stringify(replay)).not.toContain('prepared.txt')
    expect(details.mock.calls.map(call => call[1])).toEqual([made.id])
    expect(network).toHaveBeenCalledTimes(1)
    expect(await db().select().from(attachments).where(eq(attachments.chatKey, made.id))).toHaveLength(1)
    expect(await db().select().from(attachments).where(eq(attachments.chatKey, alternate.id))).toHaveLength(0)
    expect(await eventsOf(made.id, 'task_commented')).toHaveLength(0)
    const kept = await savedRequest(ids().e1, key)
    expect(kept.executedAt).toEqual(stored.executedAt)
    expect(kept.result).toEqual(stored.result)
  })
})
