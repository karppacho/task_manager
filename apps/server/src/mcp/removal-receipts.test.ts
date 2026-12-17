import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mcpRequests, tasks } from '../db/schema'
import { removalFixture, type RemovalFixture } from '../test/removal-support'
import { TEST_DATABASE_URL } from '../test/test-db'
import { fail, ok, once, type Kit } from './common'

describe.skipIf(!TEST_DATABASE_URL)('MCP durable execution receipts across task deletion', { timeout: 60_000 }, () => {
  let f: RemovalFixture
  beforeAll(async () => { f = await removalFixture('mcp-removal-receipts') })
  afterAll(async () => { await f?.close() })
  beforeEach(async () => { await f.reset() })
  const kit = async (): Promise<Kit> => ({ ctx: { db: f.db, actor: await f.actor('m1') } } as Kit)
  const receipt = async (key: string) => (await f.db.select().from(mcpRequests).where(and(eq(mcpRequests.userId, f.company.ids.m1), eq(mcpRequests.key, key))))[0]!

  it('late finalization after the operational COMMIT cannot restore stored or returned task content', async () => {
    const caller = await kit(), key = 'delayed-finalizer'
    let entered!: () => void, resume!: () => void, taskId = ''
    const paused = new Promise<void>((resolve) => { entered = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const writing = once(caller, 'create_task', key, async () => {
      const task = await f.make()
      taskId = task.id; entered(); await released
      return ok(`Private title ${task.title} ${task.id}`, { task })
    })
    try {
      await paused
      expect((await receipt(key)).executedAt).not.toBeNull()
      expect((await receipt(key)).taskIds).toContain(taskId)
      await f.dropTask(taskId)
    } finally { resume() }
    const result = await writing
    expect(result.structuredContent).toMatchObject({ repeated: true, removed: true })
    expect(JSON.stringify(result)).not.toContain(taskId)
    expect(JSON.stringify((await receipt(key)).result)).not.toContain('Private title')
    let repeated = false
    const replay = await once(caller, 'create_task', key, async () => { repeated = true; return ok('must not execute', {}) })
    expect(repeated).toBe(false)
    expect(replay.structuredContent).toMatchObject({ removed: true })
    expect(await f.db.select().from(tasks)).toEqual([])
  })

  it('TTL before later deletion keeps execution identity and refs; no recreation after24h or restart', async () => {
    const caller = await kit(), key = 'expired-before-delete'
    const created = await once(caller, 'create_task', key, async () => { const task = await f.make(); return ok(`Created ${task.title}`, { task }) })
    const taskId = (created.structuredContent!.task as { id: string }).id
    await f.db.update(mcpRequests).set({ createdAt: new Date(Date.now() - 48 * 3_600_000) }).where(eq(mcpRequests.key, key))
    const expired = await once(caller, 'create_task', key, async () => { throw Error('executed twice') })
    expect(expired.structuredContent).toEqual({ repeated: true })
    expect((await receipt(key)).taskIds).toContain(taskId)
    expect(JSON.stringify((await receipt(key)).result)).not.toContain(taskId)
    await f.dropTask(taskId)
    const replay = await once(await kit(), 'create_task', key, async () => { throw Error('deleted task recreated') })
    expect(replay.structuredContent).toMatchObject({ removed: true })
    expect((await receipt(key)).redactedAt).not.toBeNull()
  })

  it('a postCOMMIT callback error retains the executed key and safe receipt', async () => {
    const caller = await kit(), key = 'error-after-commit'
    await expect(once(caller, 'create_task', key, async () => { await f.make(); throw Error('after operational COMMIT') })).rejects.toThrow('after operational COMMIT')
    expect((await receipt(key)).executedAt).not.toBeNull()
    const replay = await once(caller, 'create_task', key, async () => { throw Error('executed twice') })
    expect(replay.structuredContent).toMatchObject({ repeated: true })
    expect(await f.db.select().from(tasks)).toHaveLength(1)
  })

  it.each(['comment', 'checklist', 'attachment'] as const)('atomic receipt for %s survives deletion and sanitizes the entire response', async (operation) => {
    const task = await f.make(), caller = await kit(), key = `related-${operation}`
    await once(caller, operation, key, async () => {
      if (operation === 'comment') await f.chats.postToTask(caller.ctx.actor, task.id, { body: 'Private message body' })
      else if (operation === 'checklist') await f.service.addChecklistItem(caller.ctx.actor, task.id, { text: 'Private checklist' })
      else await f.files.create(caller.ctx.actor, task.id, { storageKey: `tasks/${task.id}/file`, fileName: 'Private filename', mime: 'text/plain', sizeBytes: 1 })
      return ok('Private content without a UUID in text', { task_id: task.id, secret_text: 'Private nested content' })
    })
    expect((await receipt(key)).taskIds).toContain(task.id)
    await f.dropTask(task.id)
    const stored = await receipt(key)
    expect(stored.redactedAt).not.toBeNull()
    expect(JSON.stringify(stored.result)).not.toContain('Private')
    const replay = await once(caller, operation, key, async () => { throw Error('repeated') })
    expect(replay.structuredContent).toMatchObject({ removed: true })
  })

  it('assertCanUpload→external download failure after deletion is sanitized as NOT executed and releases the claim', async () => {
    const task = await f.make(), caller = await kit(), key = 'failed-download'
    let entered!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { entered = resolve }), released = new Promise<void>((resolve) => { resume = resolve })
    const downloading = once(caller, 'attach_file', key, async () => {
      await f.files.assertCanUpload(caller.ctx.actor, task.id)
      entered(); await released
      return fail(`Download failed, open /?task=${task.id}`, { code: 'file_download_failed', category: 'internal', details: { attach_url: `/?task=${task.id}` } })
    })
    await paused
    try { await f.dropTask(task.id) } finally { resume() }
    const result = await downloading
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'not_found' })
    expect(JSON.stringify(result)).not.toContain(task.id)
    expect(await receipt(key)).toBeUndefined()
  })

  it('unknown pending execution is not declared completed or automatically replayed after24h', async () => {
    const caller = await kit(), key = 'pending-unknown'
    await f.db.insert(mcpRequests).values({ userId: caller.ctx.actor.id, key, tool: 'create_task', createdAt: new Date(Date.now() - 48 * 3_600_000) })
    const result = await once(caller, 'create_task', key, async () => { throw Error('unknown action repeated') })
    expect(result.structuredContent).toMatchObject({ code: 'request_in_progress', retryable: false })
    expect(result.structuredContent).not.toHaveProperty('retry_after_ms')
    expect((await receipt(key)).executedAt).toBeNull()
  })
})
