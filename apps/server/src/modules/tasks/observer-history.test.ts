import type { Task, TaskDetailsDto } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskEvents, tasks } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('hot-replacement history respects current visibility', { timeout: 60_000 }, () => {
  let testDb: TestDb | undefined
  let app: FastifyInstance | undefined
  let company: Company

  beforeAll(async () => {
    // createTestDb requires explicit 127.0.0.1:5433, creates its own random DB,
    // and applies real migrations/reference data. No working data is reused.
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db, schedule: false })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    try {
      await app?.close()
    } finally {
      await testDb?.drop()
    }
  }, 60_000)

  it('redacts replacement title and task ID when the replacement is invisible', async () => {
    // E3 belongs to another branch and has no see_all_tasks right. The owner
    // creates both tasks for E1; observation grants E3 access only to A.
    const [a, b] = await testDb!.db.insert(tasks).values([
      { title: 'Audit observed task A', authorId: company.ids.o, responsibleId: company.ids.e1,
        dueDate: '2099-01-15', priority: 'hot' },
      { title: 'Audit confidential replacement B', authorId: company.ids.o, responsibleId: company.ids.e1,
        dueDate: '2099-01-15', priority: 'medium' },
    ]).returning()

    const observed = await company.call('o', 'PUT', `/api/tasks/${a!.id}/observers`, { userIds: [company.ids.e3] })
    expect(observed.statusCode, observed.body).toBe(200)
    const hiddenBefore = await company.call('e3', 'GET', `/api/tasks/${b!.id}`)
    expect(hiddenBefore.statusCode, hiddenBefore.body).toBe(404)

    // Exercise real authorization, replacement logic, audit event recording,
    // and the HTTP details projection rather than constructing a raw payload.
    const replaced = await company.call('o', 'PATCH', `/api/tasks/${b!.id}`, { priority: 'hot', replaceHot: true })
    expect(replaced.statusCode, replaced.body).toBe(200)
    const hiddenAfter = await company.call('e3', 'GET', `/api/tasks/${b!.id}`)
    expect(hiddenAfter.statusCode, hiddenAfter.body).toBe(404)

    const response = await company.call('e3', 'GET', `/api/tasks/${a!.id}`)
    expect(response.statusCode, response.body).toBe(200)
    const details = response.json<TaskDetailsDto>()
    expect(details.task.priority).toBe('high')
    const replacement = details.events.find((event) => {
      const priority = (event.payload.changes as { priority?: { from?: unknown; to?: unknown } } | undefined)?.priority
      return event.type === 'task_updated' && priority?.from === 'hot' && priority.to === 'high'
    })
    expect(replacement, 'A must expose its own priority change in history').toBeDefined()

    // Keep the immutable owner's history intact while restricting E3's view.
    const ownerResponse = await company.call('o', 'GET', `/api/tasks/${a!.id}`)
    expect(ownerResponse.statusCode, ownerResponse.body).toBe(200)
    const ownerEvent = ownerResponse.json<TaskDetailsDto>().events.find((event) => event.id === replacement!.id)
    expect(ownerEvent?.payload).toMatchObject({ replacedForTaskId: b!.id, replacedForTitle: b!.title })

    expect.soft(replacement!.payload).not.toHaveProperty('replacedForTitle')
    expect.soft(replacement!.payload).not.toHaveProperty('replacedForTaskId')

    const projected = async (who: 'e3' | 'e1') => {
      const response = await company.call(who, 'GET', `/api/tasks/${a!.id}`)
      expect(response.statusCode, response.body).toBe(200)
      return response.json<TaskDetailsDto>().events.find(event => event.id === replacement!.id)!.payload
    }
    const grant = await company.call('o', 'PUT', `/api/tasks/${b!.id}/observers`, { userIds: [company.ids.e3] })
    expect(grant.statusCode, grant.body).toBe(200)
    expect(await projected('e3')).toMatchObject({ replacedForTaskId: b!.id, replacedForTitle: b!.title })
    const revoke = await company.call('o', 'PUT', `/api/tasks/${b!.id}/observers`, { userIds: [] })
    expect(revoke.statusCode, revoke.body).toBe(200)
    expect(await projected('e3')).not.toHaveProperty('replacedForTaskId')
    expect(await projected('e3')).not.toHaveProperty('replacedForTitle')

    // Participation in A must not retain a reference to B after responsibility for B moves away.
    expect(await projected('e1')).toMatchObject({ replacedForTaskId: b!.id, replacedForTitle: b!.title })
    const transfer = await company.call('o', 'PATCH', `/api/tasks/${b!.id}`, { responsibleId: company.ids.e2 })
    expect(transfer.statusCode, transfer.body).toBe(200)
    expect((await company.call('e1', 'GET', `/api/tasks/${b!.id}`)).statusCode).toBe(404)
    expect(await projected('e1')).not.toHaveProperty('replacedForTaskId')
    expect(await projected('e1')).not.toHaveProperty('replacedForTitle')
    const intact = await company.call('o', 'GET', `/api/tasks/${a!.id}`)
    expect(intact.json<TaskDetailsDto>().events.find(event => event.id === replacement!.id)!.payload)
      .toMatchObject({ replacedForTaskId: b!.id, replacedForTitle: b!.title })
  })

  it('preserves authorized POST replacement history and redacts hidden, revoked and legacy references', async () => {
    const create = async (title: string, replaceHot = false) => {
      const response = await company.call('o', 'POST', '/api/tasks', {
        title, responsibleId: company.ids.e1, dueDate: '2099-01-15', priority: 'hot', ...(replaceHot ? { replaceHot: true } : {}),
      })
      expect(response.statusCode, response.body).toBe(201)
      return response.json<Task>()
    }
    const a = await create('POST observed hot task')
    const observeA = await company.call('o', 'PUT', `/api/tasks/${a.id}/observers`, { userIds: [company.ids.e3] })
    expect(observeA.statusCode, observeA.body).toBe(200)
    const b = await create('POST confidential replacement', true)
    expect((await company.call('o', 'GET', `/api/tasks/${b.id}`)).statusCode).toBe(200)
    expect((await company.call('e3', 'GET', `/api/tasks/${b.id}`)).statusCode).toBe(404)

    const saved = await testDb!.db.select().from(taskEvents)
      .where(and(eq(taskEvents.taskId, a.id), eq(taskEvents.type, 'task_updated')))
    expect(saved).toHaveLength(1)
    const replacement = saved[0]!
    const reference = { replacedForTaskId: b.id, replacedForTitle: b.title }
    expect.soft(replacement.payload).toMatchObject(reference)

    const payloadFor = async (who: 'o' | 'e1' | 'e3', eventId = replacement.id) => {
      const response = await company.call(who, 'GET', `/api/tasks/${a.id}`)
      expect(response.statusCode, response.body).toBe(200)
      const details = response.json<TaskDetailsDto>()
      expect(details.task.priority).toBe('high')
      const event = details.events.find(event => event.id === eventId)
      expect(event).toBeDefined()
      return event!.payload
    }
    expect.soft(await payloadFor('o')).toMatchObject(reference)
    expect.soft(await payloadFor('e1')).toMatchObject(reference)
    expect(await payloadFor('e3')).toEqual({ changes: { priority: { from: 'hot', to: 'high' } } })

    const grant = await company.call('o', 'PUT', `/api/tasks/${b.id}/observers`, { userIds: [company.ids.e3] })
    expect(grant.statusCode, grant.body).toBe(200)
    expect((await company.call('e3', 'GET', `/api/tasks/${b.id}`)).statusCode).toBe(200)
    expect.soft(await payloadFor('e3')).toMatchObject(reference)
    const revoke = await company.call('o', 'PUT', `/api/tasks/${b.id}/observers`, { userIds: [] })
    expect(revoke.statusCode, revoke.body).toBe(200)
    expect((await company.call('e3', 'GET', `/api/tasks/${b.id}`)).statusCode).toBe(404)
    expect(await payloadFor('e3')).toEqual({ changes: { priority: { from: 'hot', to: 'high' } } })
    expect.soft(await payloadFor('o')).toMatchObject(reference)

    // Old title-only events remain unverifiable even when the viewer can read both current tasks.
    const [legacy] = await testDb!.db.insert(taskEvents).values({ taskId: a.id, actorId: company.ids.o,
      type: 'task_updated', payload: { replacedForTitle: b.title, changes: { priority: { from: 'hot', to: 'high' } } },
    }).returning()
    for (const who of ['o', 'e1', 'e3'] as const) {
      expect(await payloadFor(who, legacy!.id)).toEqual({ changes: { priority: { from: 'hot', to: 'high' } } })
    }
    const [unchanged] = await testDb!.db.select().from(taskEvents).where(eq(taskEvents.id, replacement.id))
    expect(unchanged!.payload).toEqual(replacement.payload)
    const [old] = await testDb!.db.select().from(taskEvents).where(eq(taskEvents.id, legacy!.id))
    expect(old!.payload).toHaveProperty('replacedForTitle', b.title)
  })
})
