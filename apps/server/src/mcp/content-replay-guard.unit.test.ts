import type { Actor } from '@task-manager/shared/model'
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { contentReplayGuard, ok, type Kit } from './common'

// Guard-only checks complement the real once()/MCP/database regressions.
vi.mock('../modules/admin/guards', () => ({ currentActor: vi.fn(async (_db, actor) => actor) }))

describe('stored content replay references', () => {
  const actor = { id: randomUUID() } as Actor
  const setup = () => {
    const details = vi.fn(async (_actor: Actor, _taskId: string) => ({}))
    const kit = { ctx: { db: {}, services: { tasks: { details } } } } as unknown as Kit
    return { guard: contentReplayGuard(kit), details }
  }

  it('checks all receipt and DTO IDs, deduplicating stored references', async () => {
    const { guard, details } = setup()
    const task = randomUUID(), commentTask = randomUUID(), linked = randomUUID()
    await guard(ok('Saved', { task: { id: task }, comment: { task_id: commentTask } }), [linked, task], actor)
    expect(details.mock.calls.map(call => call[1])).toEqual([linked, task, commentTask])
    expect(details.mock.calls.every(call => call[0] === actor)).toBe(true)
  })

  it('checks prepared files by stored task IDs without requiring a task DTO', async () => {
    const { guard, details } = setup()
    const task = randomUUID()
    await guard(ok('Prepared', { file: {}, target: 'comment', prepared: true }), [task], actor)
    expect(details).toHaveBeenCalledWith(actor, task)
  })

  it.each([
    [{}, []],
    [{ task: { id: 'malformed' } }, [randomUUID()]],
    [{ comment: {} }, [randomUUID()]],
    [{}, ['malformed']],
  ])('fails closed on absent or malformed saved references: %j', async (payload, ids) => {
    const { guard, details } = setup()
    await expect(guard(ok('Saved', payload), ids, actor)).rejects.toBeDefined()
    expect(details).not.toHaveBeenCalled()
  })
})
