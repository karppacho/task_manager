import { randomUUID } from 'node:crypto'
import { and, asc, eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachments, mcpRequests, notifications, taskAttention, taskCoexecutors, taskEvents, tasks } from '../db/schema'
import { TaskService } from '../modules/tasks/service'
import { EventLog } from '../modules/tasks/events'
import type { Person } from '../test/company'
import { grantPerson } from '../test/rights'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

const REVIEW_TOOLS = ['submit_task_result', 'accept_task_result', 'return_task_result', 'set_task_observers']
const success = (result: ToolResult) => {
  expect(result.isError, text(result)).toBeUndefined()
  return result.structuredContent!
}
const refused = (result: ToolResult, code: string) => {
  expect(result.isError, text(result)).toBe(true)
  expect(result.structuredContent?.code).toBe(code)
  return result
}

describe.skipIf(!TEST_DATABASE_URL)('MCP result submission, exact review and observers', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  const create = async (extra: Record<string, unknown> = {}, who: Person = 'm1') =>
    success(await tool(who, 'create_task', { title: 'Результат MCP', responsible: 'e1', due_date: TOMORROW, ...extra })).task as { id: string; updated_at: string }
  const events = (id: string, type?: string) => db().select().from(taskEvents)
    .where(type ? and(eq(taskEvents.taskId, id), eq(taskEvents.type, type)) : eq(taskEvents.taskId, id)).orderBy(asc(taskEvents.at))
  const submit = (id: string, extra: Record<string, unknown> = {}, who: Person = 'e1') =>
    tool(who, 'submit_task_result', { task_id: id, result_comment: 'Проверенный результат', ...extra })
  const card = (id: string, who: Person = 'm1') => tool(who, 'get_task', { task_id: id })
  afterEach(() => vi.restoreAllMocks())

  it('publishes strict input/output schemas, retry keys and annotations for both client profiles', async () => {
    for (const client of [mcp, mcp.chatgpt]) {
      const listed = await client.tools()
      for (const name of [...REVIEW_TOOLS, 'create_task', 'update_task', 'change_status', 'accept_task']) {
        const spec = listed.find(entry => entry.name === name)!
        expect(spec.inputSchema).toMatchObject({ additionalProperties: false })
        expect(spec.inputSchema.properties.request_id).toBeDefined()
        expect(spec.outputSchema).toMatchObject({ additionalProperties: false })
        expect(spec.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: false })
      }
      expect(listed.find(entry => entry.name === 'accept_task_result')!.inputSchema.required).toContain('submission_event_id')
      expect(listed.find(entry => entry.name === 'return_task_result')!.inputSchema.required).toContain('comment')
    }
    const task = await create()
    const before = await events(task.id)
    for (const name of REVIEW_TOOLS) refused(await tool('m1', name, {
      task_id: task.id, submission_event_id: randomUUID(), observers: [], action: 'accept', comment: 'Причина',
    }), 'validation')
    expect(await events(task.id)).toEqual(before)
  })

  it('creates and updates the shared result requirement, trims results and preserves cause separately', async () => {
    const made = await create({ require_result_comment: true })
    expect(success(await card(made.id)).task.require_result_comment).toBe(true)
    refused(await submit(made.id, { result_comment: '   123456789  ', comment: 'Причина отдельно от результата' }), 'result_required')
    expect(await events(made.id, 'task_submitted')).toHaveLength(0)
    const response = await submit(made.id, { result_comment: '  1234567890  ', comment: 'Причина действия' })
    const body = success(response)
    expect(body.task).toMatchObject({ status: 'review', require_result_comment: true, result_comment: '1234567890', last_submitted_at: expect.any(String) })
    expect((await events(made.id, 'task_submitted'))[0]).toMatchObject({ id: body.submission_event_id,
      payload: { resultComment: '1234567890', comment: 'Причина действия' } })
    expect(text(response)).toContain(body.submission_event_id)
    expect(text(response)).toContain('1234567890')
    const other = await create()
    success(await tool('m1', 'update_task', { task_id: other.id, require_result_comment: true, request_id: randomUUID() }))
    expect(success(await card(other.id)).task.require_result_comment).toBe(true)
    refused(await submit(other.id, { result_comment: 'x'.repeat(10001) }), 'validation')
    expect(success(await submit(other.id, { result_comment: 'x'.repeat(10000) })).task.status).toBe('review')
  })

  it('requires a fresh result on resubmission and returns for the exact shown ID with the given reason', async () => {
    const made = await create({ require_result_comment: true })
    const a = success(await submit(made.id, { result_comment: 'Результат A: документы' }))
    const shown = await card(made.id)
    const view = success(shown)
    expect(view.current_submission).toEqual({ submission_event_id: a.submission_event_id, submitted_at: a.task.last_submitted_at })
    expect(view.allowed_actions).toEqual(expect.arrayContaining(['accept_result', 'return_result', 'manage_observers']))
    const fromText = text(shown).match(/submission_event_id=([0-9a-f-]{36})/)![1]!
    const returned = success(await tool('m1', 'return_task_result', { task_id: made.id, submission_event_id: fromText, comment: '  Не приложены фото  ' }))
    expect(returned.task).toMatchObject({ status: 'in_progress', due_date: TOMORROW })
    expect(success(await card(made.id)).current_submission).toBeNull()
    refused(await submit(made.id, { result_comment: undefined, comment: 'Пояснение не результат' }), 'result_required')
    const b = success(await submit(made.id, { result_comment: 'Результат B: добавлены фото' }))
    expect(b.submission_event_id).not.toBe(a.submission_event_id)
    const stale = refused(await tool('m1', 'accept_task_result', { task_id: made.id, submission_event_id: fromText }), 'conflict')
    expect(text(stale)).toContain('get_task')
    expect(text(stale)).toContain('новое решение')
    expect(await events(made.id, 'task_completed')).toHaveLength(0)
    success(await tool('m1', 'accept_task_result', { task_id: made.id, submission_event_id: b.submission_event_id }))
    expect((await events(made.id, 'task_returned'))[0]!.payload).toMatchObject({ submissionEventId: a.submission_event_id, comment: 'Не приложены фото' })
  })

  it.each(['m1', 'o', 'adm', 'e2', 'e3'] as const)('does not allow %s to submit for the actual responsible', async who => {
    const made = await create({ coexecutors: ['e2'] })
    success(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['e3'] }))
    refused(await submit(made.id, {}, who), 'forbidden')
    expect(await events(made.id, 'task_submitted')).toHaveLength(0)
  })

  it('keeps review authority with actual author/owner, independently of admin or delegated right11', async () => {
    const made = await create({ coexecutors: ['e2'] })
    success(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['e3'] }))
    const receipt = success(await submit(made.id))
    await grantPerson(db(), ids().e3, { edit_tasks: true, see_all_tasks: true })
    try {
      for (const who of ['adm', 'e1', 'e2', 'e3'] as const) {
        refused(await tool(who, 'accept_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id }), 'forbidden')
        refused(await tool(who, 'return_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id, comment: 'Не имею права' }), 'forbidden')
      }
      success(await tool('o', 'accept_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id }))
      expect(await events(made.id, 'task_completed')).toHaveLength(1)
    } finally { await grantPerson(db(), ids().e3, {}) }
  })

  it('keeps accept_task as start and the legacy done call as submission, never as review acceptance', async () => {
    const made = await create({ require_result_comment: true })
    expect(success(await tool('e1', 'accept_task', { task_id: made.id, request_id: randomUUID() })).task.status).toBe('in_progress')
    const completed = success(await tool('e1', 'change_status', { task_id: made.id, status: 'done', result_comment: 'Совместимый результат', comment: 'Причина', request_id: randomUUID() }))
    expect(completed.task.status).toBe('review')
    expect((await events(made.id, 'task_submitted'))[0]!.id).toBe(completed.submission_event_id)
    refused(await tool('m1', 'accept_task', { task_id: made.id }), 'invalid_transition')
    refused(await tool('m1', 'change_status', { task_id: made.id, status: 'done' }), 'invalid_transition')
    expect(await events(made.id, 'task_completed')).toHaveLength(0)
  })

  it('rejects missing IDs, extra accept fields and invalid return reasons without writing', async () => {
    const made = await create()
    const receipt = success(await submit(made.id))
    const before = await events(made.id)
    refused(await tool('m1', 'accept_task_result', { task_id: made.id }), 'validation')
    refused(await tool('m1', 'accept_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id, comment: 'Лишнее поле' }), 'validation')
    for (const comment of ['', '   ', 'x'.repeat(10001)]) {
      refused(await tool('m1', 'return_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id, comment }), 'validation')
    }
    expect(await events(made.id)).toEqual(before)
    success(await tool('m1', 'return_task_result', { task_id: made.id, submission_event_id: receipt.submission_event_id, comment: 'x'.repeat(10000) }))
  })

  it('keeps the decision token visible beyond the last100 history events', async () => {
    const made = await create()
    const receipt = success(await submit(made.id))
    await db().insert(taskEvents).values(Array.from({ length: 105 }, () => ({ taskId: made.id, actorId: ids().m1, type: 'task_updated', payload: {} })))
    const shown = await card(made.id)
    expect(success(shown).current_submission.submission_event_id).toBe(receipt.submission_event_id)
    expect(text(shown)).toContain(receipt.submission_event_id)
  })

  it('gives self-completion its own submission ID even with coexecutors', async () => {
    const made = await create({ responsible: 'я', coexecutors: ['e1'], require_result_comment: true })
    const result = success(await submit(made.id, {}, 'm1'))
    expect(result.task).toMatchObject({ status: 'done', coexecutors: ['E1 Тестов'] })
    expect((await events(made.id, 'task_submitted'))[0]!.id).toBe(result.submission_event_id)
    expect((await events(made.id, 'task_completed'))[0]!.payload).toMatchObject({ submissionEventId: result.submission_event_id })
    expect(success(await card(made.id)).current_submission).toBeNull()
  })

  it('requires the task document and completed children, including compatibility with_subtasks=true', async () => {
    const made = await create({ requires_document: true })
    const missing = refused(await submit(made.id), 'document_required')
    expect(text(missing)).toContain(missing.structuredContent!.details.attach_url)
    await db().insert(attachments).values({ taskId: made.id, uploadedBy: ids().e1, fileName: 'proof.pdf', storageKey: `test/${randomUUID()}`, sizeBytes: 10, mime: 'application/pdf' })
    const child = await create({ title: 'Подзадача с приёмкой', parent_id: made.id })
    const blocked = refused(await tool('e1', 'change_status', { task_id: made.id, status: 'done', with_subtasks: true }), 'subtasks_open')
    expect(text(blocked)).toContain(child.id)
    expect(await events(child.id, 'task_submitted')).toHaveLength(0)
    const childResult = success(await submit(child.id))
    refused(await submit(made.id), 'subtasks_open')
    success(await tool('m1', 'accept_task_result', { task_id: child.id, submission_event_id: childResult.submission_event_id }))
    expect(success(await submit(made.id)).task.status).toBe('review')
  })

  it('uses names and IDs from text for observers without creating executor memberships or roles', async () => {
    const made = await create()
    const observers = success(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['e3'], request_id: randomUUID() }))
    expect(observers.task).toMatchObject({ observers: [{ id: ids().e3, name: 'E3 Тестов' }], coexecutors: [] })
    expect(await db().select().from(taskCoexecutors).where(eq(taskCoexecutors.taskId, made.id))).toHaveLength(0)
    const seen = await card(made.id, 'e3')
    const observerId = text(seen).match(/E3 Тестов \(id ([0-9a-f-]{36})\)/)![1]!
    expect(observerId).toBe(ids().e3)
    expect(success(seen).allowed_actions).not.toEqual(expect.arrayContaining(['complete']))
    success(await tool('e3', 'add_comment', { task_id: made.id, text: 'Прочитал как наблюдатель' }))
    refused(await tool('e3', 'set_task_observers', { task_id: made.id, observers: [] }), 'forbidden')
    success(await submit(made.id))
    expect(success(await tool('m1', 'set_task_observers', { task_id: made.id, observers: [observerId, 'e2'] })).task.observers).toHaveLength(2)
    success(await tool('m1', 'set_task_observers', { task_id: made.id, observers: [] }))
    refused(await card(made.id, 'e3'), 'not_found')
  })

  it('keeps assignment, optimistic locking and fresh author checks in the shared observer transaction', async () => {
    const made = await create()
    refused(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['d1'] }), 'forbidden')
    success(await tool('m1', 'update_task', { task_id: made.id, title: 'Версия изменилась' }))
    refused(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['e3'], expected_updated_at: made.updated_at }), 'conflict')
    const original = TaskService.prototype.setObservers
    vi.spyOn(TaskService.prototype, 'setObservers').mockImplementationOnce(async function (this: TaskService, actor, taskId, input, options) {
      await db().update(tasks).set({ authorId: ids().d1 }).where(eq(tasks.id, taskId))
      return original.call(this, actor, taskId, input, options)
    })
    refused(await tool('m1', 'set_task_observers', { task_id: made.id, observers: ['e3'] }), 'forbidden')
    expect(success(await card(made.id, 'd1')).task.observers).toEqual([])
  })

  it('filters review separately from in_progress and active overdue while exposing result data in text', async () => {
    const made = await create({ due_date: '2020-01-01' })
    success(await submit(made.id))
    const waiting = await tool('m1', 'list_tasks', { status: 'review', query: 'Результат MCP' })
    expect(success(waiting).tasks.some((task: { id: string }) => task.id === made.id)).toBe(true)
    expect(text(waiting)).toContain('Проверенный результат')
    const active = success(await tool('m1', 'list_tasks', { status: 'in_progress' }))
    expect(active.tasks.some((task: { id: string }) => task.id === made.id)).toBe(false)
    const overdue = success(await tool('m1', 'list_tasks', { status: 'review', only_overdue: true }))
    expect(overdue.tasks).toEqual([])
  })

  it('does not fetch a later B for the receipt of A after commit, including a durable replay', async () => {
    const made = await create({ require_result_comment: true })
    let originalId: string | undefined
    let laterId: string | undefined
    const original = TaskService.prototype.submitResult
    vi.spyOn(TaskService.prototype, 'submitResult').mockImplementationOnce(async function (this: TaskService, actor, taskId, input) {
      const receipt = await original.call(this, actor, taskId, input)
      originalId = receipt.submissionEventId
      const returned = await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'return', submissionEventId: originalId, comment: 'Нужно дополнить' })
      expect(returned.statusCode, returned.body).toBe(200)
      const resubmitted = await mcp.company.call('e1', 'POST', `/api/tasks/${taskId}/transition`, { to: 'done', resultComment: 'Результат B после возврата' })
      expect(resubmitted.statusCode, resubmitted.body).toBe(200)
      laterId = (await events(taskId, 'task_submitted')).at(-1)!.id
      return receipt
    })
    const key = randomUUID()
    const first = success(await submit(made.id, { result_comment: 'Результат A до возврата', request_id: key }))
    expect(first).toMatchObject({ submission_event_id: originalId, task: { result_comment: 'Результат A до возврата' } })
    expect(first.submission_event_id).not.toBe(laterId)
    const replay = success(await submit(made.id, { request_id: key }))
    expect(replay).toMatchObject({ repeated: true, submission_event_id: originalId, task: { result_comment: 'Результат A до возврата' } })
    const latest = success(await card(made.id))
    expect(latest).toMatchObject({ task: { result_comment: 'Результат B после возврата' }, current_submission: { submission_event_id: laterId } })
    refused(await tool('m1', 'accept_task_result', { task_id: made.id, submission_event_id: first.submission_event_id }), 'conflict')
    expect(await events(made.id, 'task_submitted')).toHaveLength(2)
  })

  it('concurrent submission and acceptance create one transition and do not repeat attention or notifications', async () => {
    const made = await create()
    const submissions = await Promise.all([submit(made.id, { request_id: randomUUID() }), submit(made.id, { request_id: randomUUID() })])
    const valid = submissions.filter(result => !result.isError)
    expect(valid).toHaveLength(1)
    const receipt = success(valid[0]!)
    expect(await events(made.id, 'task_submitted')).toHaveLength(1)
    const decisionKey = randomUUID()
    const args = { task_id: made.id, submission_event_id: receipt.submission_event_id, request_id: decisionKey }
    const decisions = await Promise.all([tool('m1', 'accept_task_result', args), tool('m1', 'accept_task_result', args)])
    expect(decisions.some(result => !result.isError)).toBe(true)
    const before = {
      events: await events(made.id),
      notifications: await db().select().from(notifications).where(eq(notifications.taskId, made.id)),
      attention: await db().select().from(taskAttention).innerJoin(taskEvents, eq(taskAttention.eventId, taskEvents.id)).where(eq(taskEvents.taskId, made.id)),
    }
    expect(before.events.filter(event => event.type === 'task_completed')).toHaveLength(1)
    expect(success(await tool('m1', 'accept_task_result', args)).repeated).toBe(true)
    refused(await tool('m1', 'accept_task_result', { ...args, request_id: randomUUID() }), 'conflict')
    expect(await events(made.id)).toEqual(before.events)
    expect(await db().select().from(notifications).where(eq(notifications.taskId, made.id))).toEqual(before.notifications)
    expect(await db().select().from(taskAttention).innerJoin(taskEvents, eq(taskAttention.eventId, taskEvents.id)).where(eq(taskEvents.taskId, made.id))).toEqual(before.attention)
  })

  it('keeps the atomic execution marker after a post-commit failure and cannot submit twice on retry', async () => {
    const made = await create()
    const key = randomUUID()
    const prototype = TaskService.prototype as unknown as { announce: (...args: unknown[]) => Promise<void> }
    vi.spyOn(prototype, 'announce').mockRejectedValueOnce(new Error('test failure after commit'))
    refused(await submit(made.id, { request_id: key }), 'internal')
    const [stored] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e1), eq(mcpRequests.key, key)))
    expect(stored!.executedAt).not.toBeNull()
    const retry = success(await submit(made.id, { request_id: key }))
    expect(retry.repeated).toBe(true)
    expect(await events(made.id, 'task_submitted')).toHaveLength(1)
  })

  it('does not disclose a saved no-op update to a removed observer, even with a different retry task_id', async () => {
    const made = await create({ title: 'Скрытое название для replay', description: 'Скрытое описание для replay' })
    const observer = await mcp.company.call('m1', 'PUT', `/api/tasks/${made.id}/observers`, { userIds: [ids().e3] })
    expect(observer.statusCode, observer.body).toBe(200)
    success(await submit(made.id, { result_comment: 'Скрытый результат для replay' }))
    const key = randomUUID()
    const args = { task_id: made.id, request_id: key }
    const first = success(await tool('e3', 'update_task', args))
    expect(first.task).toMatchObject({ id: made.id, description: 'Скрытое описание для replay', result_comment: 'Скрытый результат для replay' })
    expect(success(await tool('e3', 'update_task', args))).toMatchObject({ repeated: true, task: first.task })
    const [saved] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e3), eq(mcpRequests.key, key)))
    expect(saved!.taskIds).toEqual([]) // A no-op has no EventLog execution marker; the stored TaskOut still needs authorization.
    const revoked = await mcp.company.call('m1', 'PUT', `/api/tasks/${made.id}/observers`, { userIds: [] })
    expect(revoked.statusCode, revoked.body).toBe(200)
    refused(await card(made.id, 'e3'), 'not_found')
    const before = await events(made.id)
    const mine = await create({ title: 'Доступная задача для подмены аргумента', responsible: 'я' }, 'e3')
    for (const taskId of [made.id, mine.id]) {
      const replay = await tool('e3', 'update_task', { task_id: taskId, request_id: key })
      expect(success(replay)).toEqual({ repeated: true })
      for (const secret of ['Скрытое название для replay', 'Скрытое описание для replay', 'Скрытый результат для replay', 'M1 Тестов', 'E1 Тестов', made.id]) {
        expect(JSON.stringify(replay)).not.toContain(secret)
      }
    }
    expect(await events(made.id)).toEqual(before)
    const [kept] = await db().select().from(mcpRequests).where(and(eq(mcpRequests.userId, ids().e3), eq(mcpRequests.key, key)))
    expect(kept!.executedAt).toEqual(saved!.executedAt)
    expect(kept!.result).toEqual(saved!.result)
  })

  it('hides a prior submission receipt after responsibility is reassigned and preserves the original execution', async () => {
    const made = await create()
    const key = randomUUID()
    const first = success(await submit(made.id, { request_id: key }))
    expect(success(await submit(made.id, { request_id: key }))).toMatchObject({ repeated: true, submission_event_id: first.submission_event_id })
    const returned = await mcp.company.call('m1', 'POST', `/api/tasks/${made.id}/review`, { action: 'return', submissionEventId: first.submission_event_id, comment: 'Передать другому ответственному' })
    expect(returned.statusCode, returned.body).toBe(200)
    const changed = await mcp.company.call('m1', 'PATCH', `/api/tasks/${made.id}`, { responsibleId: ids().e2 })
    expect(changed.statusCode, changed.body).toBe(200)
    refused(await card(made.id, 'e1'), 'not_found')
    const before = await events(made.id)
    const replay = await submit(made.id, { request_id: key })
    expect(success(replay)).toEqual({ repeated: true })
    expect(JSON.stringify(replay)).not.toContain(first.submission_event_id)
    expect(JSON.stringify(replay)).not.toContain(first.task.result_comment)
    expect(await events(made.id)).toEqual(before)
  })

  it.each(['accept_task_result', 'return_task_result', 'set_task_observers'] as const)('withholds %s full replay when current task visibility cannot be confirmed', async name => {
    const made = await create()
    const submitted = success(await submit(made.id))
    const key = randomUUID()
    const args = name === 'set_task_observers'
      ? { task_id: made.id, observers: ['e3'], request_id: key }
      : { task_id: made.id, submission_event_id: submitted.submission_event_id, ...(name === 'return_task_result' ? { comment: 'Нужна доработка' } : {}), request_id: key }
    const first = success(await tool('m1', name, args))
    expect(success(await tool('m1', name, args))).toMatchObject({ repeated: true, task: first.task })
    const before = await events(made.id)
    const read = vi.spyOn(TaskService.prototype, 'details').mockRejectedValueOnce(new Error('test replay visibility read unavailable'))
    const replay = await tool('m1', name, args)
    read.mockRestore()
    expect(success(replay)).toEqual({ repeated: true })
    expect(JSON.stringify(replay)).not.toContain(made.id)
    expect(JSON.stringify(replay)).not.toContain('Проверенный результат')
    expect(await events(made.id)).toEqual(before)
    expect(success(await tool('m1', name, args))).toMatchObject({ repeated: true, task: first.task })
  })

  it('returns the committed submission receipt after rollback/retry, never the first attempt ID', async () => {
    const made = await create()
    const attemptedIds: string[] = []
    const record = EventLog.prototype.record
    vi.spyOn(EventLog.prototype, 'record').mockImplementation(async function (this: EventLog, task, type, payload) {
      const id = await record.call(this, task, type, payload)
      if (task.id === made.id && type === 'task_submitted') attemptedIds.push(id)
      return id
    })
    const flush = EventLog.prototype.flush
    vi.spyOn(EventLog.prototype, 'flush').mockImplementationOnce(async function (this: EventLog) {
      await flush.call(this)
      throw Object.assign(new Error('test transaction rollback'), { code: '55P03' })
    })
    const receipt = success(await submit(made.id, { request_id: randomUUID() }))
    expect(attemptedIds).toHaveLength(2)
    expect(receipt.submission_event_id).toBe(attemptedIds[1])
    expect(receipt.submission_event_id).not.toBe(attemptedIds[0])
    const committed = await events(made.id, 'task_submitted')
    expect(committed).toHaveLength(1)
    expect(committed[0]!.id).toBe(receipt.submission_event_id)
    expect(committed[0]!.at.toISOString()).toBe(receipt.task.last_submitted_at)
  })

  it('redacts text and result receipt after task deletion, preserving execution identity', async () => {
    const made = await create()
    const key = randomUUID()
    const submitted = success(await submit(made.id, { request_id: key }))
    const preview = await mcp.company.call('m1', 'POST', `/api/tasks/${made.id}/removal-preview`)
    expect(preview.statusCode, preview.body).toBe(200)
    const removed = await mcp.company.call('m1', 'DELETE', `/api/tasks/${made.id}`, { previewToken: preview.json().previewToken })
    expect(removed.statusCode, removed.body).toBe(200)
    const replay = await submit(made.id, { request_id: key })
    expect(success(replay)).toMatchObject({ repeated: true, removed: true })
    expect(JSON.stringify(replay)).not.toContain('Проверенный результат')
    expect(JSON.stringify(replay)).not.toContain(submitted.submission_event_id)
  })
})
