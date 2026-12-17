import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { rm } from 'node:fs/promises'
import type { Task, TaskDetailsDto } from '@task-manager/shared/model'
import { and, asc, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { attachments, checklistItems, dueChangeRequests, notificationDefaults, notificationPrefs, notifications,
  taskAdditionalResponsibles, taskAttention, taskCoexecutors, taskEvents, taskObservers, tasks, type NewTask } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { seedReferenceData } from '../../db/reference-data'
import { AttachmentService } from '../attachments/service'
import { spool } from '../attachments/spool'
import { Scheduler } from '../notifications/scheduler'
import { loadActors } from '../rights/actor'
import { lockStructure } from '../org/locks'
import { loadReviewHistory } from './repository'
import * as repository from './repository'
import { TaskService } from './service'

describe.skipIf(!TEST_DATABASE_URL)('result submission and ID-bound review', { timeout: 30_000 }, () => {
  let handle: TestDb
  let app: FastifyInstance
  let company: Company
  const db = () => handle.db
  const actor = async (who: Person) => (await loadActors(db(), [company.ids[who]])).get(company.ids[who])!
  const row = async (id: string) => (await db().select().from(tasks).where(eq(tasks.id, id)))[0]!
  const history = (id: string) => db().select().from(taskEvents).where(eq(taskEvents.taskId, id)).orderBy(asc(taskEvents.at))
  const notices = (id: string) => db().select().from(notifications).where(eq(notifications.taskId, id))
  const submission = async (id: string) => (await history(id)).filter((event) => event.type === 'task_submitted').at(-1)!
  const submit = (id: string, extra: Record<string, unknown> = {}, who: Person = 'e1') =>
    company.call(who, 'POST', `/api/tasks/${id}/transition`, { to: 'done', ...extra })
  const decide = async (id: string, action: 'accept' | 'return', who: Person = 'm1', extra: Record<string, unknown> = {}) =>
    company.call(who, 'POST', `/api/tasks/${id}/review`, { action, submissionEventId: (await submission(id)).id, ...extra })
  const create = async (overrides: Partial<NewTask> = {}) => {
    const [task] = await db().insert(tasks).values({ title: 'Приёмка', authorId: company.ids.m1,
      responsibleId: company.ids.e1, dueDate: '2099-02-03', ...overrides }).returning()
    return task!
  }
  function gate() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => { release = resolve })
    return { promise, release }
  }
  async function reached(promise: Promise<unknown>) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Expected production gate was not reached')), 3000)
      })])
    } finally { clearTimeout(timer) }
  }
  /** Observe actual SQL completion and actual transaction rollback, without replacing production query results. */
  function interceptTransactions(afterQuery: (text: string, values: unknown[], transactionId: number) => Promise<void>,
    afterRollback: (error: unknown) => Promise<void> = async () => {}) {
    const original = db().transaction.bind(db())
    type Transaction = Parameters<Parameters<typeof original>[0]>[0]
    let sequence = 0
    return vi.spyOn(db(), 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof original>[1]): Promise<T> => {
      const transactionId = ++sequence
      try {
        return await original(async (tx) => {
          const client = (tx as unknown as { session: { client: {
            query: (statement: string | { text: string }, values?: unknown[]) => Promise<unknown>
          } } }).session.client
          const originalQuery = client.query
          client.query = async (statement, values) => {
            const result = await originalQuery.call(client, statement, values)
            await afterQuery(typeof statement === 'string' ? statement : statement.text, values ?? [], transactionId)
            return result
          }
          try { return await action(tx) } finally { client.query = originalQuery }
        }, config)
      } catch (error) {
        await afterRollback(error)
        throw error
      }
    })
  }

  beforeAll(async () => {
    handle = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: db() })
    await app.ready()
    company = await createCompany(handle, app)
    await grantPerson(db(), company.ids.e3, { edit_tasks: true, see_all_tasks: true })
  }, 60_000)
  afterAll(async () => { await app?.close(); await handle?.drop() }, 60_000)
  afterEach(() => vi.restoreAllMocks())

  it.each(['m1', 'o', 'adm', 'e2', 'e3'] as Person[])('does not let %s submit for the responsible', async (who) => {
    const task = await create()
    await db().insert(taskCoexecutors).values({ taskId: task.id, userId: company.ids.e2 })
    for (const to of ['done', 'review']) expect((await submit(task.id, { to }, who)).statusCode).toBe(403)
    expect(await history(task.id)).toEqual([])
    expect((await row(task.id)).status).toBe('new')
  })

  it.each(['done', 'review'])('normalizes %s to review, preserves the result and notifies the author once', async (to) => {
    const task = await create({ requireResultComment: true })
    const response = await submit(task.id, { to, resultComment: '  Достаточный результат  ' })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json<Task>()).toMatchObject({ status: 'review', completedAt: null, resultComment: 'Достаточный результат' })
    const event = await submission(task.id)
    expect(event.payload).toMatchObject({ reviewRequired: true, resultComment: 'Достаточный результат' })
    expect((await row(task.id)).lastSubmittedAt?.toISOString()).toBe(event.at.toISOString())
    expect(await notices(task.id)).toMatchObject([{ userId: company.ids.m1, event: 'review', pushMode: 'instant' }])
    expect((await history(task.id)).some((entry) => entry.type === 'task_completed')).toBe(false)
    expect((await submit(task.id)).statusCode).toBe(409)
  })

  it('self completion keeps both audit events and only one observer notification and attention', async () => {
    const task = await create({ authorId: company.ids.e1 })
    await db().insert(taskCoexecutors).values({ taskId: task.id, userId: company.ids.e2 })
    await db().insert(taskObservers).values({ taskId: task.id, userId: company.ids.e3 })
    expect((await submit(task.id)).json<Task>().status).toBe('done')
    const events = await history(task.id)
    expect(events.map((event) => event.type)).toEqual(['task_submitted', 'task_completed'])
    expect(events[0]!.payload).toMatchObject({ reviewRequired: false })
    expect(events[1]!.payload).toMatchObject({ submissionEventId: events[0]!.id, submittedAt: events[0]!.at.toISOString() })
    expect(await notices(task.id)).toMatchObject([{ userId: company.ids.e3 }])
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, events[0]!.id))).toEqual([])
    expect(await db().select().from(taskAttention).where(eq(taskAttention.eventId, events[1]!.id))).toMatchObject([{ userId: company.ids.e3 }])
  })

  it.each(['e1', 'e2', 'adm', 'e3'] as Person[])('does not let %s accept or return a submitted task', async (who) => {
    const task = await create()
    await db().insert(taskCoexecutors).values({ taskId: task.id, userId: company.ids.e2 })
    await submit(task.id)
    for (const action of ['accept', 'return'] as const) {
      expect((await decide(task.id, action, who, action === 'return' ? { comment: 'Исправить' } : {})).statusCode).toBe(403)
    }
    expect((await row(task.id)).status).toBe('review')
    expect(await history(task.id)).toHaveLength(1)
  })

  it.each(['m1', 'o'] as Person[])('%s accepts the exact submission and informs the responsible', async (who) => {
    const task = await create()
    await submit(task.id, { resultComment: 'Первый результат' })
    const event = await submission(task.id)
    const response = await decide(task.id, 'accept', who)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json<Task>()).toMatchObject({ status: 'done', lastSubmittedAt: event.at.toISOString() })
    expect((await history(task.id)).at(-1)!.payload).toMatchObject({ submissionEventId: event.id, submittedAt: event.at.toISOString() })
    const accepted = (await notices(task.id)).filter((notice) => notice.userId === company.ids.e1)
    expect(accepted).toHaveLength(1)
    expect(accepted[0]!.payload.title).toContain('Результат принят')
    const completion = (await history(task.id)).at(-1)!
    expect(await db().select().from(taskAttention).where(and(eq(taskAttention.eventId, completion.id), eq(taskAttention.userId, company.ids.e1)))).toHaveLength(1)
    expect((await decide(task.id, 'accept', who)).statusCode).toBe(409)
    expect((await history(task.id)).filter((entry) => entry.type === 'task_completed')).toHaveLength(1)
  })

  it('requires a return comment, keeps old snapshots, and rejects a stale earlier submission', async () => {
    const task = await create({ requireResultComment: true })
    await submit(task.id, { resultComment: 'Первый результат' })
    const first = await submission(task.id)
    for (const comment of [undefined, '', '   ']) expect((await decide(task.id, 'return', 'm1', { comment })).statusCode).toBe(400)
    expect((await decide(task.id, 'return', 'm1', { comment: '  Доработать  ' })).json<Task>()).toMatchObject({ status: 'in_progress', dueDate: task.dueDate })
    expect((await submit(task.id)).json().error).toBe('result_required')
    expect((await submit(task.id, { resultComment: 'Следующий результат' })).statusCode).toBe(200)
    const response = await company.call('m1', 'POST', `/api/tasks/${task.id}/review`, { action: 'accept', submissionEventId: first.id })
    expect(response.statusCode).toBe(409)
    expect((await row(task.id)).status).toBe('review')
    const events = await loadReviewHistory(db(), task.id)
    expect(events.map((event) => event.type)).toEqual(['task_submitted', 'task_returned', 'task_submitted'])
    expect(events[0]!.payload.resultComment).toBe('Первый результат')
    expect(events[1]!.payload).toMatchObject({ submissionEventId: first.id, comment: 'Доработать' })
  })

  it('serializes concurrent submission and concurrent opposite decisions without duplicate side effects', async () => {
    const task = await create()
    const submits = await Promise.all([submit(task.id), submit(task.id)])
    expect(submits.map((response) => response.statusCode).sort()).toEqual([200, 409])
    const replies = await Promise.all([decide(task.id, 'accept'), decide(task.id, 'return', 'o', { comment: 'Доработать' })])
    expect(replies.map((response) => response.statusCode).sort()).toEqual([200, 409])
    expect(await history(task.id)).toHaveLength(2)
    expect((await notices(task.id)).filter((notice) => notice.userId === company.ids.e1)).toHaveLength(1)
  })

  it('loads the current submission and full review history beyond the 100-event details page', async () => {
    const task = await create()
    await submit(task.id)
    const first = await submission(task.id)
    await db().insert(taskEvents).values(Array.from({ length: 110 }, () => ({ taskId: task.id, type: 'task_commented', payload: {} })))
    const details = (await company.call('m1', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
    expect(details.events).toHaveLength(100)
    expect(details.events.some((event) => event.id === first.id)).toBe(false)
    expect(details.currentSubmission).toEqual({ eventId: first.id, submittedAt: first.at.toISOString() })
    expect(await loadReviewHistory(db(), task.id)).toHaveLength(1)
    expect((await decide(task.id, 'accept')).statusCode).toBe(200)
    expect((await company.call('m1', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>().currentSubmission).toBeNull()
  })

  it('shows the active return reason only to responsible people and clears it across workflow changes', async () => {
    const task = await create()
    await db().insert(taskAdditionalResponsibles).values({ taskId: task.id, userId: company.ids.e2 })
    await db().insert(taskObservers).values({ taskId: task.id, userId: company.ids.e3 })
    const details = async (who: Person) => {
      const response = await company.call(who, 'GET', `/api/tasks/${task.id}`)
      expect(response.statusCode, response.body).toBe(200)
      return response.json<TaskDetailsDto>()
    }
    expect(await details('e1')).not.toHaveProperty('currentReturnReason')
    expect((await submit(task.id)).statusCode).toBe(200)
    expect((await decide(task.id, 'return', 'm1', { comment: 'Добавьте дату' })).statusCode).toBe(200)
    for (const who of ['e1', 'e2'] as const) {
      const card = await details(who)
      expect(card.currentReturnReason).toBe('Добавьте дату')
      expect(card.task).not.toHaveProperty('currentReturnReason')
    }
    for (const who of ['e3', 'm1', 'o'] as const) expect(await details(who)).not.toHaveProperty('currentReturnReason')

    expect((await submit(task.id)).statusCode).toBe(200)
    expect(await details('e1')).not.toHaveProperty('currentReturnReason')
    expect((await decide(task.id, 'return', 'm1', { comment: 'Приложите итог' })).statusCode).toBe(200)
    expect((await details('e1')).currentReturnReason).toBe('Приложите итог')
    expect((await submit(task.id)).statusCode).toBe(200)
    expect((await decide(task.id, 'accept')).statusCode).toBe(200)
    expect(await details('e1')).not.toHaveProperty('currentReturnReason')
    expect((await company.call('m1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress', comment: 'Новая работа' })).statusCode).toBe(200)
    expect(await details('e1')).not.toHaveProperty('currentReturnReason')
  })

  it('recovers the current return reason beyond the history page without treating other comments as review feedback', async () => {
    const task = await create({ status: 'in_progress' })
    const read = async () => (await company.call('e1', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
    expect(await read()).not.toHaveProperty('currentReturnReason')
    expect((await submit(task.id)).statusCode).toBe(200)
    expect((await decide(task.id, 'return', 'm1', { comment: 'Добавьте срок' })).statusCode).toBe(200)
    await db().insert(taskEvents).values(Array.from({ length: 105 }, () => ({
      taskId: task.id, type: 'task_commented', payload: { comment: 'Сообщение в обсуждении' },
    })))
    const detail = await read()
    expect(detail.events).toHaveLength(100)
    expect(detail.events.every(event => event.type === 'task_commented')).toBe(true)
    expect(detail.currentReturnReason).toBe('Добавьте срок')
  })

  it('keeps result A and token A together when real return and resubmission B happen between view and details', async () => {
    const task = await create()
    await submit(task.id, { resultComment: 'Результат A' })
    const first = await submission(task.id)
    const service = new TaskService(db())
    const internals = service as unknown as { buildDetails: (...args: unknown[]) => Promise<TaskDetailsDto> }
    const original = internals.buildDetails.bind(service)
    const viewed = gate(), continueRead = gate()
    vi.spyOn(internals, 'buildDetails').mockImplementation(async (...args) => {
      viewed.release()
      await continueRead.promise
      return original(...args)
    })
    const reading = service.details(await actor('m1'), task.id)
    try {
      await reached(viewed.promise)
      expect((await decide(task.id, 'return', 'm1', { comment: 'Доработать A' })).statusCode).toBe(200)
      expect((await submit(task.id, { resultComment: 'Результат B' })).statusCode).toBe(200)
      const second = await submission(task.id)
      expect(second.id).not.toBe(first.id)
      continueRead.release()
      const details = await reading
      expect(details.task.resultComment).toBe('Результат A')
      expect(details.currentSubmission).toEqual({ eventId: first.id, submittedAt: first.at.toISOString() })
      const response = await company.call('m1', 'POST', `/api/tasks/${task.id}/review`, {
        action: 'accept', submissionEventId: details.currentSubmission!.eventId,
      })
      expect(response.statusCode).toBe(409)
      expect(await row(task.id)).toMatchObject({ status: 'review', resultComment: 'Результат B' })
    } finally {
      continueRead.release()
      await Promise.allSettled([reading])
    }
  })

  it('freezes task fields, checklist, assignments, due requests and task documents while allowing discussion and observers', async () => {
    const task = await create()
    const [item] = await db().insert(checklistItems).values({ taskId: task.id, text: 'Проверка', sort: 1 }).returning()
    const [request] = await db().insert(dueChangeRequests).values({ taskId: task.id, requestedBy: company.ids.e1,
      newDueDate: '2099-03-04', reason: 'Срок' }).returning()
    const [file] = await db().insert(attachments).values({ taskId: task.id, uploadedBy: company.ids.e1,
      storageKey: `review/${randomUUID()}`, fileName: 'result.txt', sizeBytes: 5, mime: 'text/plain' }).returning()
    await submit(task.id)
    for (const patch of [{ title: 'Другой' }, { dueDate: '2099-04-05' }, { responsibleId: company.ids.e2 },
      { priority: 'hot' }, { requireResultComment: true }, { requiresDocument: true }, { description: 'Иное содержание' }]) {
      expect((await company.call('m1', 'PATCH', `/api/tasks/${task.id}`, patch)).statusCode).toBe(403)
    }
    expect((await company.call('m1', 'PUT', `/api/tasks/${task.id}/coexecutors`, { userIds: [company.ids.e2] })).statusCode).toBe(403)
    expect((await company.call('m1', 'PATCH', `/api/checklist/${item!.id}`, { done: false })).statusCode).toBe(403)
    expect((await company.call('m1', 'POST', `/api/due-requests/${request!.id}/decide`, { approve: true })).statusCode).toBe(403)
    const files = new AttachmentService(db(), {} as never)
    await expect(files.assertCanUpload(await actor('m1'), task.id)).rejects.toMatchObject({ status: 403 })
    await expect(files.remove(await actor('m1'), file!.id)).rejects.toMatchObject({ status: 403 })
    expect((await company.call('m1', 'PUT', `/api/tasks/${task.id}/observers`, { userIds: [company.ids.e2] })).statusCode).toBe(200)
    const details = (await company.call('e2', 'GET', `/api/tasks/${task.id}`)).json<TaskDetailsDto>()
    expect(details.allowedActions.comment).toBe(true)
    expect(details.allowedActions.edit).toBe(false)
    const prepared = await files.createChatFile(await actor('e2'), task.id, {
      storageKey: `review-comment/${randomUUID()}`, fileName: 'comment.txt', sizeBytes: 1, mime: 'text/plain',
    }, { taskOnly: true })
    const message = await company.call('e2', 'POST', `/api/chats/${task.id}/messages`, { body: 'Уточнение на приёмке', attachmentIds: [prepared.id] })
    expect(message.statusCode, message.body).toBe(201)
    expect((await row(task.id)).title).toBe(task.title)
  })

  it('rechecks upload eligibility after the storage write races with submission', async () => {
    const task = await create({ requiresDocument: false })
    let begin!: () => void
    let release!: () => void
    const began = new Promise<void>((resolve) => { begin = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    const spooled = await spool(Readable.from([Buffer.from('file')]))
    const files = new AttachmentService(db(), {
      put: async (_key: string, body: Readable) => { for await (const _chunk of body) { /* Consume the actual file stream. */ } begin(); await held },
      get: async () => { throw new Error('Unexpected read') },
      delete: async () => {},
    })
    const uploading = files.attachTaskFile(await actor('e1'), task.id, spooled, { fileName: 'result.txt', claimedMime: 'text/plain' })
    try {
      await reached(Promise.race([began, uploading]))
      expect(spooled.size).toBe(4)
      await submit(task.id)
      release()
      await expect(uploading).rejects.toMatchObject({ status: 403 })
    } finally {
      release()
      await Promise.allSettled([uploading])
      await rm(spooled.path, { force: true })
    }
    expect(await db().select().from(attachments).where(eq(attachments.taskId, task.id))).toEqual([])
  })

  it('does not cascade completion, and allows cancellation of review children with their submission references', async () => {
    const parent = await create()
    const child = await create({ parentId: parent.id })
    for (const withSubtasks of [undefined, true]) expect((await submit(parent.id, { withSubtasks })).json().error).toBe('subtasks_open')
    await submit(child.id)
    expect((await submit(parent.id, { withSubtasks: true })).json().error).toBe('subtasks_open')
    const childSubmission = await submission(child.id)
    const cancel = await submit(parent.id, { cancelled: true, comment: 'Не требуется', withSubtasks: true }, 'm1')
    expect(cancel.statusCode, cancel.body).toBe(200)
    expect(await row(child.id)).toMatchObject({ status: 'done', cancelled: true })
    expect((await history(child.id)).at(-1)!.payload).toMatchObject({ submissionEventId: childSubmission.id, byParent: { id: parent.id } })
    expect((await history(child.id)).some((event) => event.type === 'task_completed')).toBe(false)
  })

  it('prevents child reopening while the parent is on review and rechecks children before acceptance', async () => {
    const parent = await create()
    const child = await create({ parentId: parent.id, authorId: company.ids.e1 })
    await submit(child.id)
    await submit(parent.id)
    const reopened = await company.call('e1', 'POST', `/api/tasks/${child.id}/transition`, { to: 'in_progress', comment: 'Доработка' })
    expect(reopened.statusCode).toBe(409)
    expect((await company.call('e1', 'POST', '/api/tasks', { parentId: parent.id, title: 'Новая', responsibleId: company.ids.e2, dueDate: '2099-01-01' })).statusCode).toBe(400)
    // A corrupt/imported legacy child is still checked, regardless of the earlier submission.
    await db().update(tasks).set({ status: 'in_progress', completedAt: null }).where(eq(tasks.id, child.id))
    expect((await decide(parent.id, 'accept')).json().error).toBe('subtasks_open')
  })

  it('resolves a child-reopen race against parent submission under the same family lock', async () => {
    const parent = await create()
    const child = await create({ parentId: parent.id, authorId: company.ids.e1 })
    await submit(child.id)
    const responses = await Promise.all([
      submit(parent.id),
      company.call('e1', 'POST', `/api/tasks/${child.id}/transition`, { to: 'in_progress', comment: 'Доработка' }),
    ])
    expect(responses.filter((response) => response.statusCode === 200)).toHaveLength(1)
    expect((await row(parent.id)).status === 'review' && (await row(child.id)).status !== 'done').toBe(false)
  })

  it('rolls back P before retrying C so a real C-to-P hot decision can finish without a cycle', async () => {
    const suffix = randomUUID().slice(-12)
    const parent = await create({ id: `20000000-0000-4000-8000-${suffix}`, priority: 'hot' })
    const child = await create({ id: `10000000-0000-4000-8000-${suffix}`, parentId: parent.id, authorId: company.ids.e1 })
    const service = new TaskService(db())
    const request = await service.requestHot(await actor('e1'), child.id, {})
    const parentHeld = gate(), continueSubmission = gate(), childHeld = gate(), continueDecision = gate()
    const rolledBack = gate(), continueRetry = gate()
    let parentOnce = true, childOnce = true, rollbackOnce = true
    interceptTransactions(async (text, values) => {
      if (!text.toLowerCase().includes('for update')) return
      if (parentOnce && values[0] === parent.id) {
        parentOnce = false
        parentHeld.release()
        await continueSubmission.promise
      } else if (childOnce && values[0] === child.id) {
        childOnce = false
        childHeld.release()
        await continueDecision.promise
      }
    }, async (error) => {
      const pg = error as { code?: string; cause?: { code?: string } }
      if (rollbackOnce && (pg.cause?.code ?? pg.code) === '55P03') {
        rollbackOnce = false
        rolledBack.release()
        await continueRetry.promise
      }
    })
    const submitting = submit(child.id)
    let deciding: ReturnType<typeof company.call> | undefined
    try {
      await reached(parentHeld.promise)
      deciding = company.call('m1', 'POST', `/api/hot-requests/${request.id}/decide`, { approve: true })
      await reached(childHeld.promise)
      continueSubmission.release()
      await reached(rolledBack.promise)
      // Submission's actual rollback has released P before the decision continues from C to P.
      continueDecision.release()
      const decision = await deciding
      expect(decision.statusCode, decision.body).toBe(200)
      continueRetry.release()
      expect((await submitting).statusCode).toBe(200)
      expect((await row(parent.id)).priority).toBe('high')
      expect((await row(child.id)).status).toBe('done')
      expect((await history(child.id)).filter((event) => event.type === 'task_submitted')).toHaveLength(1)
      expect((await history(child.id)).filter((event) => event.type === 'task_completed')).toHaveLength(1)
      expect((await notices(child.id)).filter((notice) => notice.event === 'hot_decision')).toHaveLength(1)
      expect(rollbackOnce).toBe(false)
    } finally {
      continueSubmission.release(); continueDecision.release(); continueRetry.release()
      await Promise.allSettled([submitting, ...(deciding ? [deciding] : [])])
    }
  })

  it('returns a bounded conflict after eight real busy-lock rollbacks without side effects', async () => {
    const task = await create()
    const held = gate(), release = gate()
    const blocking = db().transaction(async (tx) => {
      await repository.lockTask(tx, task.id)
      held.release()
      await release.promise
    })
    try {
      await reached(held.promise)
      const attempts = vi.spyOn(db(), 'transaction')
      const response = await submit(task.id)
      expect(response.statusCode).toBe(409)
      expect(attempts).toHaveBeenCalledTimes(8)
      expect(await history(task.id)).toEqual([])
      expect(await notices(task.id)).toEqual([])
    } finally { release.release(); await blocking }
  })

  it('preserves cancellation rights but never grants admin/right11 the right to reopen', async () => {
    const task = await create()
    await submit(task.id)
    const event = await submission(task.id)
    expect((await submit(task.id, { cancelled: true, comment: 'Не требуется' }, 'e3')).statusCode).toBe(200)
    expect((await history(task.id)).at(-1)!.payload.submissionEventId).toBe(event.id)
    for (const who of ['adm', 'e3'] as Person[]) expect((await company.call(who, 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress', comment: 'Открыть' })).statusCode).toBe(403)
    expect((await company.call('m1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress', comment: 'Открыть' })).statusCode).toBe(200)
  })

  it('validates direct service inputs and preserves review defaults without rewriting preferences', async () => {
    const task = await create({ requireResultComment: true })
    const service = new TaskService(db())
    await expect(service.transition(await actor('e1'), task.id, { to: 'review', resultComment: 'short' })).rejects.toMatchObject({ body: { error: 'result_required' } })
    await expect(service.transition(await actor('e1'), task.id, { to: 'done', resultComment: 'x'.repeat(10001) })).rejects.toHaveProperty('name', 'ZodError')
    await db().insert(notificationPrefs).values({ userId: company.ids.m1, event: 'closed', channel: 'push', mode: 'off' })
    await db().delete(notificationDefaults).where(eq(notificationDefaults.event, 'review'))
    expect((await seedReferenceData(db())).notificationDefaults).toBe(3)
    expect((await seedReferenceData(db())).notificationDefaults).toBe(0)
    expect(await db().select().from(notificationPrefs).where(and(eq(notificationPrefs.userId, company.ids.m1), eq(notificationPrefs.event, 'closed')))).toMatchObject([{ mode: 'off' }])
    await submit(task.id, { resultComment: 'Корректный результат' })
    expect(await notices(task.id)).toMatchObject([{ pushMode: 'instant', event: 'review' }])
  })

  it('skips review tasks for overdue and reminders, and rechecks active status after a real candidate was read', async () => {
    const due = await create({ dueDate: '2026-11-11', dueTime: '10:00' })
    await submit(due.id)
    const future = await create({ dueDate: '2026-11-12', createdAt: new Date('2026-11-01T00:00:00Z') })
    await submit(future.id)
    const scheduler = new Scheduler(db(), loadConfig({ NODE_ENV: 'test' }), {} as never)
    const internals = scheduler as unknown as {
      overdue: (tx: typeof handle.db, now: Date) => Promise<string[]>
      reminders: (tx: typeof handle.db, now: Date) => Promise<string[]>
    }
    await db().transaction(async (tx) => {
      await lockStructure(tx, 'read')
      await internals.overdue(tx, new Date('2026-11-11T10:00:00Z'))
      await internals.reminders(tx, new Date('2026-11-11T10:00:00Z'))
    })
    expect((await history(due.id)).some((event) => event.type === 'task_overdue')).toBe(false)
    expect((await notices(due.id)).some((notice) => notice.event === 'overdue' || notice.event === 'reminder')).toBe(false)
    expect((await notices(future.id)).some((notice) => notice.event === 'reminder')).toBe(false)

    const racing = await create({ status: 'in_progress', dueDate: '2026-11-11', dueTime: '10:00' })
    const selected = gate(), continueRead = gate()
    const original = repository.loadTasks
    let once = true
    vi.spyOn(repository, 'loadTasks').mockImplementation(async (conn, where) => {
      const loaded = await original(conn, where)
      if (once && conn !== db() && loaded.some((task) => task.id === racing.id)) {
        once = false
        selected.release()
        await continueRead.promise
      }
      return loaded
    })
    const running = db().transaction(async (tx) => {
      await lockStructure(tx, 'read')
      return internals.overdue(tx, new Date('2026-11-11T10:00:00Z'))
    })
    try {
      await reached(selected.promise)
      expect((await submit(racing.id)).statusCode).toBe(200)
      continueRead.release()
      await running
    } finally { continueRead.release(); await Promise.allSettled([running]) }
    expect((await history(racing.id)).some((event) => event.type === 'task_overdue')).toBe(false)
  })
})
