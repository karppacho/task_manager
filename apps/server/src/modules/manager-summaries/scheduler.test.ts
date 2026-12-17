import { asc, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import * as schema from '../../db/schema'
import { chats, managerSummaryClock, managerSummaryTasks, messages, taskEvents, tasks, users } from '../../db/schema'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { lockStructure } from '../org/locks'
import { sendDueManagerSummaries } from './scheduler'

const at = (date: string) => new Date(date + '+03:00')

describe.skipIf(!TEST_DATABASE_URL)('manager summary scheduler with PostgreSQL', () => {
  let instance: TestDb
  let ownerId: string
  let managerId: string
  let workerId: string

  beforeAll(async () => {
    instance = await createTestDb()
    async function person(login: string, role: 'owner' | 'member', manager: string | null) {
      const [row] = await instance.db.insert(users).values({
        login, firstName: login, lastName: 'Тестовый', role, isAdmin: role === 'owner', managerId: manager, jobTitle: 'Должность', passwordHash: 'fixture',
      }).returning({ id: users.id })
      return row!.id
    }
    ownerId = await person('summary-owner', 'owner', null)
    managerId = await person('summary-manager', 'member', ownerId)
    workerId = await person('summary-worker', 'member', managerId)
  })
  afterAll(async () => { await instance?.drop() })

  const deliveries = () => instance.db.select({ user: chats.createdBy, body: messages.payload, at: messages.createdAt })
    .from(messages).innerJoin(chats, eq(chats.id, messages.chatId)).where(eq(messages.kind, 'manager_summary')).orderBy(asc(messages.createdAt))

  it('starts at installation, rolls the whole due day back on failure, and retries once per recipient in order', async () => {
    const db = instance.db
    const [installed] = await db.select().from(managerSummaryClock)
    expect(installed?.id).toBe(1)
    await sendDueManagerSummaries(db, new Date(installed!.lastCheckedAt.getTime() - 7 * 86_400_000))
    expect(await deliveries()).toHaveLength(0)

    const checkpoint = at('2026-07-30T18:00:00')
    const due = at('2026-07-31T18:00:00')
    await db.update(managerSummaryClock).set({ lastCheckedAt: checkpoint })
    await sendDueManagerSummaries(db, new Date(due.getTime() - 1))
    expect(await deliveries()).toHaveLength(0)
    // Force the later, monthly insertion to fail after the weekly insertions in this private database.
    await db.execute(sql`ALTER TABLE messages ADD CONSTRAINT qa_reject_monthly_summary
      CHECK (kind IS DISTINCT FROM 'manager_summary' OR payload->>'period' <> 'month')`)
    try {
      await expect(sendDueManagerSummaries(db, due)).rejects.toThrow()
      expect(await deliveries()).toHaveLength(0)
      expect((await db.select().from(managerSummaryClock))[0]?.lastCheckedAt).toEqual(checkpoint)
    } finally {
      await db.execute(sql`ALTER TABLE messages DROP CONSTRAINT qa_reject_monthly_summary`)
    }

    await Promise.all([sendDueManagerSummaries(db, due), sendDueManagerSummaries(db, due)])
    await sendDueManagerSummaries(db, new Date(due.getTime() + 60_000))
    const rows = await deliveries()
    expect(rows).toHaveLength(4)
    for (const user of [ownerId, managerId]) {
      const personal = rows.filter(row => row.user === user)
      expect(personal.map(row => row.body?.period)).toEqual(['week', 'month'])
      expect(personal[1]!.at.getTime()).toBeGreaterThan(personal[0]!.at.getTime())
    }
    expect((await db.select().from(managerSummaryClock))[0]?.lastCheckedAt).toEqual(due)
  })

  it('waits for a pre-cutoff completion to commit and includes it in exactly its own Friday report', async () => {
    const db = instance.db
    const friday = at('2026-08-21T18:00:00')
    const closure = at('2026-08-21T17:59:59.998')
    await db.update(managerSummaryClock).set({ lastCheckedAt: at('2026-08-20T18:00:00') })
    const [task] = await db.insert(tasks).values({
      title: 'Перед самой отправкой', authorId: workerId, responsibleId: workerId, dueDate: '2026-08-21',
    }).returning({ id: tasks.id })

    const writer = await instance.pool.connect()
    let publication: Promise<void> | undefined
    try {
      await writer.query('BEGIN')
      const tx = drizzle(writer, { schema })
      // Same lock order as TaskService.run → EventLog.record. Hold the transaction across the send time.
      await lockStructure(tx, 'read')
      await tx.update(tasks).set({ status: 'done', completedAt: closure }).where(eq(tasks.id, task!.id))
      await tx.insert(taskEvents).values({
        taskId: task!.id, actorId: workerId, type: 'task_completed', at: closure, payload: { responsibleIds: [workerId] },
      })
      publication = sendDueManagerSummaries(db, friday)
      // Observe the waiting DB session from the writer itself; no timing assumption about when the worker starts.
      await vi.waitFor(async () => {
        const { rows } = await writer.query<{ waiting: boolean }>(`SELECT EXISTS (
          SELECT FROM pg_locks mine JOIN pg_locks other USING (locktype, database, classid, objid, objsubid)
          WHERE mine.pid=pg_backend_pid() AND mine.granted AND mine.locktype='advisory'
          AND NOT other.granted AND other.mode='ExclusiveLock') AS waiting`)
        expect(rows[0]?.waiting).toBe(true)
      }, { timeout: 5000, interval: 25 })
      await writer.query('COMMIT')
    } catch (error) {
      await writer.query('ROLLBACK')
      throw error
    } finally {
      writer.release()
      await publication
    }

    await sendDueManagerSummaries(db, friday)
    await sendDueManagerSummaries(db, at('2026-08-28T18:00:00'))
    const details = await db.select({ recipient: chats.createdBy, report: messages.payload }).from(managerSummaryTasks)
      .innerJoin(messages, eq(messages.id, managerSummaryTasks.messageId)).innerJoin(chats, eq(chats.id, messages.chatId))
      .where(eq(managerSummaryTasks.taskId, task!.id))
    expect(details).toEqual([{ recipient: managerId, report: expect.objectContaining({ period: 'week', from: '2026-08-17' }) }])
    expect((await deliveries()).filter(row => row.user === managerId && row.body?.from === '2026-08-24')).toHaveLength(1)
  }, 15_000)
})
