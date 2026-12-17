import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { CreateTaskInput } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { attachments, chatReads, dueChangeRequests, fileCleanupOutbox, messages, notifications, taskEvents, taskTombstones, tasks } from '../../db/schema'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { removalFixture, type RemovalFixture } from '../../test/removal-support'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { drainFileCleanup, enqueueFileCleanup, FileCleanupWorker } from '../attachments/cleanup'
import { TaskRemovalService } from './removal'
import { Notifier } from '../notifications/dispatcher'
import { Scheduler } from '../notifications/scheduler'

describe.skipIf(!TEST_DATABASE_URL)('permanent removal lifecycle races', { timeout: 60_000 }, () => {
  let f: RemovalFixture
  beforeAll(async () => { f = await removalFixture('removal-races') })
  afterAll(async () => { await f?.close() })
  beforeEach(async () => { await f.reset() })

  it.each(['comment', 'readmark', 'unsent', 'transition', 'reopen', 'due', 'scheduler', 'child'] as const)('delete before queued %s cannot leave/recreate operational rows', async (operation) => {
    const task = await f.make('m1', { dueDate: '2026-11-04' }), me = await f.actor('m1'), responsible = await f.actor('e1')
    if (operation === 'reopen') {
      await f.service.transition(responsible, task.id, { to: 'done' })
      const submission = (await f.service.details(me, task.id)).currentSubmission
      expect(submission).toBeTruthy()
      await expect(f.service.review(me, task.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
    }
    const preview = await f.removal.preview(me, task.id)
    const gate = await holdLock(f.testDb, 'SELECT pg_advisory_xact_lock(2026110601)')
    const deleting = observed(f.removal.remove(me, task.id, preview.previewToken))
    let writing: Promise<unknown> | undefined
    try {
      await waitForLockWaiters(f.testDb, 1)
      const input = CreateTaskInput.parse({ title: 'Новый ребёнок', responsibleId: f.company.ids.e1, dueDate: '2099-12-20', parentId: task.id })
      writing = observed<unknown>(operation === 'comment' ? f.chats.post(me, task.id, { body: 'Поздний комментарий' })
        : operation === 'readmark' ? f.chats.markRead(me, task.id)
        : operation === 'unsent' ? f.files.createChatFile(me, task.id, { storageKey: `chats/${task.id}/late`, fileName: 'Late', mime: 'text/plain', sizeBytes: 1 })
        : operation === 'transition' ? f.service.transition(responsible, task.id, { to: 'done' })
        : operation === 'reopen' ? f.service.transition(me, task.id, { to: 'in_progress', comment: 'Synthetic reopen' })
        : operation === 'due' ? f.service.requestDueChange(responsible, task.id, { dueDate: '2026-11-20', reason: 'Synthetic due request' })
        : operation === 'scheduler' ? new Scheduler(f.db, f.config, new Notifier(f.db, f.config)).tick(new Date('2026-11-06T09:15:00Z'))
        : f.service.create(me, input))
      await waitForLockWaiters(f.testDb, 2)
      await gate.release(); await deleting
      if (operation === 'scheduler') await expect(writing).resolves.toBeUndefined()
      else await expect(writing).rejects.toMatchObject({ status: 404 })
      for (const table of [tasks, attachments, chatReads, dueChangeRequests, taskEvents]) expect(await f.db.select().from(table)).toEqual([])
      expect(await f.db.select().from(notifications).where(eq(notifications.taskId, task.id))).toEqual([])
      expect(await f.db.select().from(messages).where(eq(messages.taskId, task.id))).toEqual([])
      expect(await f.db.select().from(taskTombstones)).toHaveLength(1)
    } finally { await gate.release(); await deleting.catch(() => {}); await writing?.catch(() => {}) }
  })

  it.each(['child', 'transition'] as const)('%s commits before deletion: old preview is rejected with no partial removal or deadlock', async (operation) => {
    const task = await f.make(), me = await f.actor('m1'), preview = await f.removal.preview(me, task.id)
    const responsible = await f.actor('e1')
    let pause!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { pause = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const transaction = f.db.transaction.bind(f.db)
    type Transaction = Parameters<Parameters<typeof transaction>[0]>[0]
    let firstWriter = true
    // NOWAIT writers do not queue on a row gate. Run every real SQL action, then pause before COMMIT,
    // retaining the writer's task and shared structure locks; deletion must physically wait for them.
    const spy = vi.spyOn(f.db, 'transaction').mockImplementation(async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof transaction>[1]): Promise<T> => {
      const pauseBeforeCommit = firstWriter
      firstWriter = false
      return transaction(async (tx) => {
        const result = await action(tx)
        if (pauseBeforeCommit) { pause(); await released }
        return result
      }, config)
    })
    const writing = observed(operation === 'child'
      ? f.service.create(me, CreateTaskInput.parse({ title: 'Ребёнок', responsibleId: f.company.ids.e1, dueDate: '2099-12-20', parentId: task.id }))
      : f.service.transition(responsible, task.id, { to: 'done' }))
    let deleting: Promise<unknown> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        paused,
        writing.then(() => { throw new Error('Writer committed before the transaction barrier') }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Writer did not reach the transaction barrier')), 10_000) }),
      ])
      clearTimeout(timer)
      deleting = observed(f.removal.remove(me, task.id, preview.previewToken))
      await waitForLockWaiters(f.testDb, 1)
      resume(); await writing
      await expect(deleting).rejects.toMatchObject({ status: 409, body: { error: 'stale_preview' } })
      expect(await f.db.select().from(tasks)).toHaveLength(operation === 'child' ? 2 : 1)
      expect(await f.db.select().from(taskTombstones)).toEqual([])
    } finally {
      clearTimeout(timer); resume()
      await writing.catch(() => {}); await deleting?.catch(() => {})
      spy.mockRestore()
    }
  })

  it('replay hashing/storage reads hold no lifecycle SQL lock; concurrent removal wins the immutable recheck', async () => {
    const task = await f.make(), me = await f.actor('m1'), uploadId = randomUUID(), bytes = Buffer.from('the same synthetic bytes')
    const path = join(f.dir, 'spooled'), spooled = { path, size: bytes.length, head: bytes }
    await writeFile(path, bytes)
    const file = await f.files.attachTaskFile(me, task.id, spooled, { fileName: 'Test.txt' }, uploadId)
    let entered!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { entered = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const get = f.storage.get.bind(f.storage)
    const spy = vi.spyOn(f.storage, 'get').mockImplementation(async (key) => {
      const result = await get(key)
      if (key.includes(task.id) && !key.endsWith('-w320')) { entered(); await released }
      return result
    })
    const replaying = observed(f.files.attachTaskFile(me, task.id, spooled, { fileName: 'Test.txt' }, uploadId))
    try {
      await paused
      await f.dropTask(task.id) // Must finish while hash IO remains paused.
      resume()
      await expect(replaying).rejects.toMatchObject({ status: 404 })
      expect(await f.db.select().from(attachments).where(eq(attachments.id, file.id))).toEqual([])
    } finally { resume(); spy.mockRestore(); await replaying.catch(() => {}) }
    await drainFileCleanup(f.db, f.storage, new Date(Date.now() + 1000))
    expect(await f.db.select().from(fileCleanupOutbox)).toEqual([])
  })

  it('an old cleanup worker cannot acknowledge a new enqueue/lease; removal returns before slow object IO', async () => {
    const task = await f.make(), me = await f.actor('m1'), key = `tasks/${task.id}/slow`
    await f.storage.put(key, Readable.from('x'), { contentType: 'text/plain', size: 1 })
    await f.files.create(me, task.id, { storageKey: key, fileName: 'Slow', mime: 'text/plain', sizeBytes: 1 })
    let entered!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { entered = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const storage = { put: f.storage.put.bind(f.storage), get: f.storage.get.bind(f.storage), delete: async (stored: string) => {
      if (stored === key) { entered(); await released }
      return f.storage.delete(stored)
    } }
    const worker = new FileCleanupWorker(f.db, storage, () => {})
    const service = new TaskRemovalService(f.db, () => worker.kick())
    try {
      const preview = await service.preview(me, task.id)
      const receipt = await service.remove(me, task.id, preview.previewToken)
      expect(receipt.removedTaskIds).toEqual([task.id])
      await paused
      await enqueueFileCleanup(f.db, [key]) // Invalidate the first worker's claim while it is in IO.
    } finally { resume(); await worker.close() }
    expect(await f.db.select().from(fileCleanupOutbox)).toHaveLength(1)
    await drainFileCleanup(f.db, f.storage)
    expect(await f.db.select().from(fileCleanupOutbox)).toEqual([])
  })
})
