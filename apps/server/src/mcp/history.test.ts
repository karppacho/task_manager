import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import type { Task } from '@task-manager/shared/model'
import { attachments, checklistItems, messages, notifications, taskAttention, taskEvents, tasks } from '../db/schema'
import { EventLog } from '../modules/tasks/events'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp } from './test-helpers'
import { actionOf, detailsText, eventDetails } from './tools/read-history'

const name = (id: string) => `Сотрудник ${id}`

describe('checklist history projection', () => {
  it('describes discussion history by message reference without copying comment contents', () => {
    const details = eventDetails('task_commented', { messageId: 'message', body: 'private', attachmentIds: ['file'] }, name)
    expect(details).toEqual({ message_id: 'message' })
    expect(actionOf('task_commented', details)).toBe('Комментарий в обсуждении')
  })
  it.each([
    [{ text: { from: 'Было', to: 'Стало' } }, 'переименовал(а) пункт чек-листа', { item_change: { from: 'Было', to: 'Стало' } }],
    [{ done: { from: false, to: true } }, 'отметил(а) пункт чек-листа', { done_change: { from: false, to: true }, done: true }],
    [{ done: { from: true, to: false } }, 'снял(а) отметку с пункта чек-листа', { done_change: { from: true, to: false }, done: false }],
    [{ text: { from: 'Было', to: 'Стало' }, done: { from: false, to: true } }, 'переименовал(а) и отметил(а) пункт чек-листа', { item_change: { from: 'Было', to: 'Стало' }, done_change: { from: false, to: true } }],
    [{ text: { from: 'Было', to: 'Стало' }, done: { from: true, to: false } }, 'переименовал(а) пункт чек-листа и снял(а) отметку', { item_change: { from: 'Было', to: 'Стало' }, done_change: { from: true, to: false } }],
  ])('preserves actual before/after values: %j', (changes, action, expected) => {
    const details = eventDetails('checklist_item_updated', { itemId: 'i', changes }, name, () => 'Пункт')
    expect(details).toMatchObject(expected)
    expect(actionOf('checklist_item_updated', details)).toBe(action)
    if ('text' in changes) {
      expect(details.item).toBe('Стало')
      expect(detailsText(details)).toContain('«Было» → «Стало»')
    }
    if ('done' in changes && changes.done.to === false) expect(detailsText(details)).toContain('отметка снята')
  })

  it('exposes missing previous values as null and leaves unrecognised old events neutral', () => {
    const details = eventDetails('checklist_item_updated', { changes: { text: { to: 'Новое' }, done: { to: false } } }, name)
    expect(details).toEqual({ item: 'Новое', done: false, item_change: { from: null, to: 'Новое' }, done_change: { from: null, to: false } })
    expect(detailsText(details)).toContain('(прежний текст неизвестен) → «Новое»')
    for (const changes of [undefined, null, {}, { done: {} }, { done: { to: 'false' } }, { text: 5 }]) {
      const old = eventDetails('checklist_item_updated', { itemId: 'i', changes }, name)
      expect(old).toEqual({})
      expect(actionOf('checklist_item_updated', old)).toBe('изменил(а) пункт чек-листа')
    }
  })

  it('describes a removed file by its saved name', () => {
    const details = eventDetails('attachment_removed', { attachmentId: 'file', fileName: 'Договор.pdf' }, name)
    expect(details).toEqual({ file: 'Договор.pdf' })
    expect(actionOf('attachment_removed', details)).toBe('удалил(а) файл')
    expect(detailsText(details)).toBe('файл «Договор.pdf»')
  })
})

describe.skipIf(!TEST_DATABASE_URL)('history contracts and atomic file removal', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const db = () => mcp.testDb.db
  it('projects hidden parent and hot-task references for observers through both MCP reads', async () => {
    const ids = mcp.company.ids
    const [parent] = await db().insert(tasks).values({ title: 'Secret parent title', authorId: ids.m1, responsibleId: ids.e1, dueDate: TOMORROW }).returning()
    const [child] = await db().insert(tasks).values({ title: 'Observed child', parentId: parent!.id, authorId: ids.m1, responsibleId: ids.e1, dueDate: TOMORROW }).returning()
    expect((await mcp.company.call('m1', 'PUT', `/api/tasks/${child!.id}/observers`, { userIds: [ids.e3] })).statusCode).toBe(200)
    await db().insert(taskEvents).values([
      { taskId: child!.id, actorId: ids.m1, type: 'task_completed', payload: { byParent: { id: parent!.id, title: parent!.title } } },
      { taskId: child!.id, actorId: ids.m1, type: 'hot_requested', payload: { taskId: child!.id, holderTaskId: parent!.id, holderTitle: parent!.title, requestedBy: ids.m1 } },
    ])
    for (const tool of ['get_task', 'get_history']) {
      const response = await mcp.tool('e3', tool, { task_id: child!.id })
      expect(response.isError, text(response)).not.toBe(true)
      expect(JSON.stringify(response)).not.toContain(parent!.title)
    }
    expect(JSON.stringify(await mcp.tool('m1', 'get_history', { task_id: child!.id }))).toContain(parent!.title)
  })

  const create = async () => {
    const response = await mcp.company.call('m1', 'POST', '/api/tasks', { title: 'История изменений', responsibleId: mcp.company.ids.e1, dueDate: TOMORROW })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }
  const history = async (taskId: string) => {
    const result = await mcp.tool('m1', 'get_history', { task_id: taskId, limit: 100 })
    expect(result.isError, text(result)).toBeUndefined()
    return result
  }
  const historyRows = (taskId: string) => db().select().from(taskEvents).where(eq(taskEvents.taskId, taskId))
  const quietCounts = async () => ({
    messages: (await db().select({ id: messages.id }).from(messages)).length,
    notifications: (await db().select({ id: notifications.id }).from(notifications)).length,
  })
  const file = async (taskId: string, chat = false) => {
    const [row] = await db().insert(attachments).values({
      taskId: chat ? null : taskId, chatKey: chat ? taskId : null, messageId: null, uploadedBy: mcp.company.ids.m1,
      storageKey: `tasks/${taskId}/${randomUUID()}`, fileName: 'Договор.pdf', sizeBytes: 1, mime: 'application/pdf',
    }).returning()
    return row!
  }

  it('exposes immutable comment metadata through both adapters without acknowledging attention or replaying writes', async () => {
    const task = await create()
    expect((await mcp.company.call('m1', 'PUT', `/api/tasks/${task.id}/observers`, { userIds: [mcp.company.ids.e3] })).statusCode).toBe(200)
    const input = { task_id: task.id, text: 'Текст только в обсуждении', request_id: randomUUID() }
    const added = await mcp.chatgpt.tool('e1', 'add_comment', input)
    expect(added.isError, text(added)).not.toBe(true)
    const messageId = added.structuredContent!.comment.id as string
    const before = await db().select().from(taskAttention).where(inArray(taskAttention.eventId,
      db().select({ id: taskEvents.id }).from(taskEvents).where(eq(taskEvents.taskId, task.id))))
    expect(before.length).toBeGreaterThan(0)
    const repeated = await mcp.chatgpt.tool('e1', 'add_comment', input)
    expect(repeated.structuredContent).toMatchObject({ repeated: true, comment: { id: messageId } })
    for (const adapter of [mcp, mcp.chatgpt]) {
      const response = await adapter.tool('e3', 'get_history', { task_id: task.id })
      expect(response.isError, text(response)).not.toBe(true)
      const comments = response.structuredContent!.events.filter((event: { type: string }) => event.type === 'task_commented')
      expect(comments).toMatchObject([{ action: 'Комментарий в обсуждении', comment: null, details: { message_id: messageId }, via: 'ChatGPT' }])
      expect(JSON.stringify(response)).not.toContain('Текст только в обсуждении')
    }
    expect(await db().select().from(taskAttention).where(inArray(taskAttention.eventId,
      db().select({ id: taskEvents.id }).from(taskEvents).where(eq(taskEvents.taskId, task.id))))).toEqual(before)
    expect((await historyRows(task.id)).filter((event) => event.type === 'task_commented')).toHaveLength(1)
  })

  it('publishes optional strict before/after fields', async () => {
    const tools = await mcp.tools()
    const output = tools.find((tool) => tool.name === 'get_history')!.outputSchema as any
    const details = output.properties.events.items.properties.details
    expect(details.additionalProperties).toBe(false)
    for (const field of ['item_change', 'done_change']) {
      expect(details.properties[field].additionalProperties).toBe(false)
      expect(details.properties[field].required).toEqual(['from', 'to'])
      expect(details.required ?? []).not.toContain(field)
    }
  })

  it('returns distinguishable rename/tick/untick/both history through tools/call and the web API', async () => {
    const task = await create()
    const added = await mcp.tool('e1', 'checklist_add', { task_id: task.id, text: 'А' })
    expect(added.isError, text(added)).toBeUndefined()
    const id = added.structuredContent!.item.id as string
    const patches = [{ text: 'Б' }, { done: true }, { done: false }, { text: 'В', done: true }, { text: 'Г', done: false }]
    for (const patch of patches) {
      const result = await mcp.chatgpt.tool('e1', 'checklist_update', { item_id: id, ...patch })
      expect(result.isError, text(result)).toBeUndefined()
    }
    const result = await history(task.id)
    const updated = result.structuredContent!.events.filter((event: any) => event.type === 'checklist_item_updated')
    expect(updated.map((event: any) => event.action)).toEqual([
      'переименовал(а) пункт чек-листа и снял(а) отметку', 'переименовал(а) и отметил(а) пункт чек-листа',
      'снял(а) отметку с пункта чек-листа', 'отметил(а) пункт чек-листа', 'переименовал(а) пункт чек-листа',
    ])
    expect(updated.every((event: any) => event.via === 'ChatGPT')).toBe(true)
    expect(updated[0].details).toMatchObject({ item: 'Г', done: false, item_change: { from: 'В', to: 'Г' }, done_change: { from: true, to: false } })
    expect(updated[4].details).toMatchObject({ item: 'Б', item_change: { from: 'А', to: 'Б' } })
    expect(updated[4].details).not.toHaveProperty('done_change')
    expect(text(result)).toContain('«А» → «Б»')
    expect(text(result)).toContain('отметка снята')
    const web = await mcp.company.call('m1', 'GET', `/api/tasks/${task.id}`)
    expect(web.statusCode).toBe(200)
    const rows = web.json().events.filter((event: any) => event.type === 'checklist_item_updated')
    expect(rows).toHaveLength(5)
    expect(rows.find((event: any) => event.id === updated[0].id).payload.changes).toEqual({ text: { from: 'В', to: 'Г' }, done: { from: true, to: false } })
    expect((await db().select().from(checklistItems).where(eq(checklistItems.id, id)))[0]).toMatchObject({ text: 'Г', done: false })
  })

  it('writes one removal with actor/time/name/id, no notification or chat message, readable from MCP', async () => {
    const task = await create()
    const row = await file(task.id)
    const before = await quietCounts()
    const denied = await mcp.company.call('e1', 'DELETE', `/api/attachments/${row.id}`)
    expect(denied.statusCode).toBe(403)
    expect((await historyRows(task.id)).filter((event) => event.type === 'attachment_removed')).toEqual([])
    const removed = await mcp.company.call('m1', 'DELETE', `/api/attachments/${row.id}`)
    expect(removed.statusCode, removed.body).toBe(204)
    expect(await db().select().from(attachments).where(eq(attachments.id, row.id))).toEqual([])
    const events = (await historyRows(task.id)).filter((event) => event.type === 'attachment_removed')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actorId: mcp.company.ids.m1, payload: { attachmentId: row.id, fileName: 'Договор.pdf' } })
    expect(events[0]!.at).toBeInstanceOf(Date)
    expect(await quietCounts()).toEqual(before)
    const result = await history(task.id)
    const projected = result.structuredContent!.events.find((event: any) => event.type === 'attachment_removed')
    expect(projected).toMatchObject({ actor: 'M1 Тестов', action: 'удалил(а) файл', details: { file: 'Договор.pdf' } })
    expect(text(result)).toContain('удалил(а) файл: файл «Договор.pdf»')
    expect((await mcp.company.call('m1', 'DELETE', `/api/attachments/${row.id}`)).statusCode).toBe(404)
    expect((await historyRows(task.id)).filter((event) => event.type === 'attachment_removed')).toHaveLength(1)
  })

  it('rolls deletion back when recording history fails', async () => {
    const task = await create()
    const row = await file(task.id)
    const before = await quietCounts()
    const record = vi.spyOn(EventLog.prototype, 'record').mockRejectedValueOnce(new Error('history insert failed'))
    try {
      const response = await mcp.company.call('m1', 'DELETE', `/api/attachments/${row.id}`)
      expect(response.statusCode).toBe(500)
    } finally { record.mockRestore() }
    expect(await db().select().from(attachments).where(eq(attachments.id, row.id))).toHaveLength(1)
    expect((await historyRows(task.id)).filter((event) => event.type === 'attachment_removed')).toEqual([])
    expect(await quietCounts()).toEqual(before)
  })

  it('keeps completed task files and makes no task event for cancelling an unsent chat file', async () => {
    const task = await create()
    const row = await file(task.id)
    await db().update(tasks).set({ status: 'done', completedAt: new Date() }).where(eq(tasks.id, task.id))
    expect((await mcp.company.call('m1', 'DELETE', `/api/attachments/${row.id}`)).statusCode).toBe(403)
    expect(await db().select().from(attachments).where(eq(attachments.id, row.id))).toHaveLength(1)
    await db().update(tasks).set({ status: 'new', completedAt: null }).where(eq(tasks.id, task.id))
    const unsent = await file(task.id, true)
    const beforeEvents = await historyRows(task.id)
    const before = await quietCounts()
    expect((await mcp.company.call('m1', 'DELETE', `/api/attachments/${unsent.id}`)).statusCode).toBe(204)
    expect(await db().select().from(attachments).where(eq(attachments.id, unsent.id))).toEqual([])
    expect(await historyRows(task.id)).toEqual(beforeEvents)
    expect(await quietCounts()).toEqual(before)
    expect(await db().select().from(taskEvents).where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'attachment_removed')))).toEqual([])
  })
})
