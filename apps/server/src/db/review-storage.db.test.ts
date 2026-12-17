import { randomUUID } from 'node:crypto'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../test/test-db'
import { notifications, taskAttention, taskCoexecutors, taskEvents, taskObservers, tasks, users, type NewTask, type NewUser } from './schema'

async function pgCode(promise: Promise<unknown>): Promise<string | undefined> {
  try { await promise } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } }
    return e.cause?.code ?? e.code
  }
  return undefined
}
const UNIQUE = '23505'
const CHECK = '23514'
const FK = '23503'

describe.skipIf(!TEST_DATABASE_URL)('review storage on a private Postgres database', () => {
  let testDb: TestDb
  beforeAll(async () => { testDb = await createTestDb() }, 60000)
  afterAll(async () => { await testDb?.drop() }, 60000)
  let n = 0
  async function makeUser(overrides: Partial<NewUser> = {}) {
    const [row] = await testDb.db.insert(users).values({ login: 'review' + ++n, firstName: 'Review', lastName: 'Test', ...overrides }).returning()
    return row!
  }
  async function makeTask(authorId: string, responsibleId: string, overrides: Partial<NewTask> = {}) {
    const [row] = await testDb.db.insert(tasks).values({ title: 'Task', authorId, responsibleId, dueDate: '2026-11-10', ...overrides }).returning()
    return row!
  }

  it('keeps legacy defaults and stores review without completion or cancellation', async () => {
    const a = await makeUser()
    const task = await makeTask(a.id, a.id)
    expect(task).toMatchObject({ requireResultComment: false, resultComment: null, lastSubmittedAt: null })
    const review = await makeTask(a.id, a.id, { status: 'review' })
    expect(review.completedAt).toBeNull()
    expect(await pgCode(makeTask(a.id, a.id, { status: 'review', cancelled: true }))).toBe(CHECK)
    expect(await pgCode(makeTask(a.id, a.id, { status: 'review', completedAt: new Date() }))).toBe(CHECK)
  })

  it('keeps observer membership separate, unique and constrained by both foreign keys', async () => {
    const a = await makeUser()
    const observer = await makeUser()
    const task = await makeTask(a.id, a.id)
    await testDb.db.insert(taskObservers).values({ taskId: task.id, userId: observer.id })
    expect(await testDb.db.select().from(taskCoexecutors).where(eq(taskCoexecutors.taskId, task.id))).toEqual([])
    expect(await pgCode(testDb.db.insert(taskObservers).values({ taskId: task.id, userId: observer.id }))).toBe(UNIQUE)
    expect(await pgCode(testDb.db.insert(taskObservers).values({ taskId: randomUUID(), userId: observer.id }))).toBe(FK)
    expect(await pgCode(testDb.db.insert(taskObservers).values({ taskId: task.id, userId: randomUUID() }))).toBe(FK)
    await testDb.db.delete(users).where(eq(users.id, observer.id))
    expect(await testDb.db.select().from(taskObservers).where(eq(taskObservers.taskId, task.id))).toEqual([])
  })

  it('keeps concurrent attention and notification reads independent, and cascades task-owned attention', async () => {
    const a = await makeUser()
    const other = await makeUser()
    const task = await makeTask(a.id, a.id)
    const [shown] = await testDb.db.insert(taskEvents).values({ taskId: task.id, type: 'task_started' }).returning()
    await testDb.db.insert(taskAttention).values([{ userId: a.id, eventId: shown!.id }, { userId: other.id, eventId: shown!.id }])
    const displayedIds = [shown!.id]
    const [concurrent] = await testDb.db.insert(taskEvents).values({ taskId: task.id, type: 'due_change_requested' }).returning()
    await testDb.db.insert(taskAttention).values({ userId: a.id, eventId: concurrent!.id })
    expect(await pgCode(testDb.db.insert(taskAttention).values({ userId: a.id, eventId: shown!.id }))).toBe(UNIQUE)
    expect(await pgCode(testDb.db.insert(taskAttention).values({ userId: a.id, eventId: randomUUID() }))).toBe(FK)
    expect(await pgCode(testDb.db.insert(taskAttention).values({ userId: randomUUID(), eventId: shown!.id }))).toBe(FK)
    const [notice] = await testDb.db.insert(notifications).values({ userId: a.id, taskId: task.id, event: 'changed' }).returning()
    await testDb.db.update(taskAttention).set({ seenAt: new Date() })
      .where(and(eq(taskAttention.userId, a.id), inArray(taskAttention.eventId, displayedIds)))
    const pending = await testDb.db.select().from(taskAttention).where(isNull(taskAttention.seenAt))
    expect(pending.filter(row => row.userId === a.id).map(row => row.eventId)).toContain(concurrent!.id)
    expect(pending.some(row => row.userId === other.id && row.eventId === shown!.id)).toBe(true)
    expect((await testDb.db.select().from(notifications).where(eq(notifications.id, notice!.id)))[0]!.readAt).toBeNull()
    expect((await testDb.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]!.seenAt).toBeNull()
    await testDb.db.insert(taskObservers).values({ taskId: task.id, userId: other.id })
    await testDb.db.delete(tasks).where(eq(tasks.id, task.id))
    expect(await testDb.db.select().from(taskObservers).where(eq(taskObservers.taskId, task.id))).toEqual([])
    expect(await testDb.db.select().from(taskAttention).where(inArray(taskAttention.eventId, [shown!.id, concurrent!.id]))).toEqual([])
  })

})
