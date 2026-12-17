import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { mcpRequests, taskCoexecutors, taskReminders, tasks } from '../db/schema'
import { loadActors } from '../modules/rights/actor'
import { TaskReminderService } from '../modules/task-reminders/service'
import { TaskRemovalService } from '../modules/tasks/removal'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp, type ToolResult } from './test-helpers'

vi.setConfig({ hookTimeout: 60_000 })
describe.skipIf(!TEST_DATABASE_URL)('MCP personal reminders share HTTP policy without caching private notes', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const ok = (result: ToolResult) => { expect(result.isError, text(result)).toBeUndefined(); return result.structuredContent! }
  const reminderTime = '2099-01-14T10:30:00+03:00'
  async function makeTask() {
    const [task] = await mcp.testDb.db.insert(tasks).values({ title: 'Личное напоминание MCP', authorId: mcp.company.ids.m1, responsibleId: mcp.company.ids.e1, dueDate: '2099-01-14' }).returning()
    await mcp.testDb.db.insert(taskCoexecutors).values({ taskId: task!.id, userId: mcp.company.ids.e2 })
    return task!
  }
  it('publishes four strict tools and distinguishes personal reminders from the existing self-ping prohibition', async () => {
    const tools = await mcp.tools('e1')
    for (const name of ['create_task_reminder', 'list_my_task_reminders', 'update_task_reminder', 'cancel_task_reminder']) {
      const tool = tools.find(tool => tool.name === name)!
      expect(tool, name).toBeTruthy(); expect(tool.inputSchema.additionalProperties).toBe(false); expect(tool.outputSchema).toBeTruthy()
    }
    const task = await makeTask(), card = ok(await mcp.tool('e1', 'get_task', { task_id: task.id }))
    expect(card.allowed_actions).toContain('set_personal_reminder'); expect(card.allowed_actions).not.toContain('remind')
    expect((await mcp.tool('e1', 'remind_task', { task_id: task.id })).isError).toBe(true)
    const invalid = await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, user_id: mcp.company.ids.e2 })
    expect(invalid.isError).toBe(true)
  })
  it('shares the saved reminder with HTTP and keeps responsible and coexecutor data private', async () => {
    const task = await makeTask(), request_id = randomUUID()
    const created = ok(await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, comment: 'Секрет ответственного', request_id })).reminder
    const viaHttp = (await mcp.company.call('e1', 'GET', `/api/tasks/${task.id}/reminder`)).json().reminder
    expect(viaHttp.id).toBe(created.id); expect(viaHttp.remindAt).toBe('2099-01-14T07:30:00.000Z')
    const coexecutor = ok(await mcp.tool('e2', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, comment: 'Только соисполнитель', request_id: randomUUID() })).reminder
    expect(coexecutor.id).not.toBe(created.id)
    const mine = await mcp.tool('e2', 'list_my_task_reminders', { task_id: task.id })
    expect(ok(mine).reminders.map((row: { id: string }) => row.id)).toEqual([coexecutor.id])
    expect(text(mine)).not.toContain('Секрет ответственного')
    const denied = await mcp.tool('o', 'update_task_reminder', { reminder_id: created.id, expected_updated_at: created.updated_at, comment: 'Чужая правка' })
    expect(denied.isError).toBe(true); expect(text(denied)).not.toContain('Секрет ответственного')
    const repeat = await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, comment: 'Новый запрос с прежним ключом', request_id })
    expect(ok(repeat)).toEqual({ repeated: true })
    expect((await mcp.testDb.db.select().from(taskReminders).where(eq(taskReminders.taskId, task.id)))).toHaveLength(2)
    const stored = await mcp.testDb.db.select().from(mcpRequests).where(eq(mcpRequests.key, request_id))
    expect(JSON.stringify(stored[0]!.result)).not.toContain('Секрет ответственного')
  })
  it('uses versions for edits, clears the note, cancels, and never replays an obsolete private comment', async () => {
    const task = await makeTask()
    const first = ok(await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, comment: 'Удаляемый комментарий', request_id: randomUUID() })).reminder
    const request_id = randomUUID()
    const edited = ok(await mcp.tool('e1', 'update_task_reminder', { reminder_id: first.id, expected_updated_at: first.updated_at, comment: null, request_id })).reminder
    expect(edited.comment).toBeNull()
    const stale = await mcp.tool('e1', 'cancel_task_reminder', { reminder_id: first.id, expected_updated_at: first.updated_at })
    expect(stale.isError).toBe(true); expect(stale.structuredContent?.category).toBe('conflict')
    const cancelled = ok(await mcp.tool('e1', 'cancel_task_reminder', { reminder_id: edited.id, expected_updated_at: edited.updated_at, request_id: randomUUID() })).reminder
    expect(cancelled.state).toBe('cancelled')
    const replay = await mcp.tool('e1', 'update_task_reminder', { reminder_id: first.id, expected_updated_at: first.updated_at, comment: 'Удаляемый комментарий', request_id })
    expect(ok(replay)).toEqual({ repeated: true }); expect(text(replay)).not.toContain('Удаляемый комментарий')
  })
  it('redacts an execution receipt when the related task is deleted and never recreates the reminder on retry', async () => {
    const task = await makeTask(), request_id = randomUUID()
    const result = ok(await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, comment: 'Не возвращать после удаления', request_id }))
    const row = (await mcp.testDb.db.select().from(mcpRequests).where(eq(mcpRequests.key, request_id)))[0]!
    expect(row.taskIds).toContain(task.id); expect(row.executedAt).not.toBeNull()
    const author = (await loadActors(mcp.testDb.db, [mcp.company.ids.m1])).get(mcp.company.ids.m1)!
    const removal = new TaskRemovalService(mcp.testDb.db), preview = await removal.preview(author, task.id)
    await removal.remove(author, task.id, preview.previewToken)
    const replay = await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime, request_id })
    expect(ok(replay)).toEqual({ repeated: true, removed: true }); expect(text(replay)).not.toContain('Не возвращать после удаления')
    expect(await mcp.testDb.db.select().from(taskReminders).where(eq(taskReminders.id, result.reminder.id))).toEqual([])
  })
  it('rejects a stale MCP edit after an HTTP-side change, with the current note intact', async () => {
    const task = await makeTask()
    const first = ok(await mcp.tool('e1', 'create_task_reminder', { task_id: task.id, remind_at: reminderTime })).reminder
    const response = await mcp.company.call('e1', 'PATCH', `/api/task-reminders/${first.id}`, { expectedUpdatedAt: first.updated_at, comment: 'Новая запись в приложении' })
    expect(response.statusCode, response.body).toBe(200)
    const conflict = await mcp.tool('e1', 'update_task_reminder', { reminder_id: first.id, expected_updated_at: first.updated_at, comment: 'Старый черновик' })
    expect(conflict.isError).toBe(true)
    const actor = (await loadActors(mcp.testDb.db, [mcp.company.ids.e1])).get(mcp.company.ids.e1)!
    expect((await new TaskReminderService(mcp.testDb.db).getOwned(actor, first.id)).comment).toBe('Новая запись в приложении')
  })
})
