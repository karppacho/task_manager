import type { ManagerSummaryPayload, ManagerSummaryTask } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { tasks as taskRows, users } from '../db/schema'
import { storeManagerSummaries } from '../modules/manager-summaries/delivery'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('MCP delivered manager summaries', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const tool = 'get_my_manager_summary'
  const period = 'week'
  const wk: ManagerSummaryPayload = { period, from: '2026-11-09', to: '2026-11-13',
    scheduledAt: '2026-11-13T15:00:00.000Z', tasks: [] }

  it('publishes a read-only tool and distinguishes an undelivered report from a delivered empty one', async () => {
    const listed = (await mcp.tools()).find(entry => entry.name === tool)
    expect(listed?.annotations?.readOnlyHint).toBe(true)
    expect(listed?.inputSchema.additionalProperties).toBe(false)
    expect((await mcp.tool('d2', tool, { period })).structuredContent).toEqual({ summary: null, next_cursor: null })
    await storeManagerSummaries(mcp.testDb.db, new Map([[mcp.company.ids.d2, wk]]))
    const found = await mcp.tool('d2', tool, { period, at: '2026-11-10' })
    expect(found.structuredContent?.summary).toMatchObject({ from: wk.from, tasks: [], total_tasks: 0 })
    expect((await mcp.tool('d2', tool, { period: 'month' })).structuredContent?.summary).toBeNull()
    expect((await mcp.tool('d2', tool, { period, at: '2026-11-03' })).structuredContent?.summary).toBeNull()
    expect((await mcp.tool('d2', tool, { period, cursor: 'bad' })).isError).toBe(true)
  })

  it('isolates the recipient, selects the requested period and paginates only currently visible snapshots', async () => {
    const { ids } = mcp.company
    const snapshots: ManagerSummaryTask[] = []
    for (const title of ['Первый результат', 'Второй результат']) {
      const personal = snapshots.length === 0
      const completedAt = personal ? wk.scheduledAt : '2026-11-08T20:59:00.000Z'
      const [row] = await mcp.testDb.db.insert(taskRows).values({ authorId: personal ? ids.m1 : ids.o, responsibleId: ids.e1,
        title, visibility: 'private', dueDate: wk.to, status: 'done', completedAt: new Date(completedAt) }).returning()
      snapshots.push({ taskId: row!.id, title, completedAt, result: 'Сдан документ', personal,
        authorName: personal ? 'Руководитель' : 'Исходный постановщик', assignees: [{ id: ids.e1, name: 'Сотрудник' }],
        events: [{ at: completedAt, text: 'Завершена' }] })
    }
    const deliver = (report: ManagerSummaryPayload) => storeManagerSummaries(mcp.testDb.db, new Map([[ids.m1, report]]))
    await deliver({ ...wk, tasks: snapshots })
    await deliver({ ...wk, from: '2026-11-16', to: '2026-11-20', scheduledAt: '2026-11-20T15:00:00Z' })
    await deliver({ ...wk, period: 'month', from: '2026-11-01', to: '2026-11-30', scheduledAt: '2026-11-30T15:00:00Z' })
    expect((await mcp.tool('o', tool, { period })).structuredContent?.summary).toBeNull()
    expect((await mcp.tool('m1', tool, { period })).structuredContent?.summary.from).toBe('2026-11-16')
    expect((await mcp.tool('m1', tool, { period: 'month', at: wk.to })).structuredContent?.summary.from).toBe('2026-11-01')
    const input = { period, at: wk.from, limit: 1 }
    const first = await mcp.tool('m1', tool, input)
    expect(first.structuredContent).toMatchObject({ summary: { tasks: [{ ...snapshots[0], after_previous_summary: false }], total_tasks: 2,
      by_assignee: [{ id: ids.e1, name: 'Сотрудник', count: 2 }] }, next_cursor: expect.any(String) })
    for (const expected of ['Первый результат', 'Сдан документ', 'Сотрудник', 'Завершена', 'Поставил лично', 'next_cursor=']) expect(text(first)).toContain(expected)
    const cursor = first.structuredContent!.next_cursor
    expect((await mcp.tool('m1', tool, { period, cursor })).structuredContent)
      .toMatchObject({ summary: { tasks: [snapshots[1]], total_tasks: 2 }, next_cursor: null })
    expect((await mcp.tool('m1', tool, { period: 'month', cursor })).isError).toBe(true)
    expect((await mcp.tool('o', tool, { period, cursor })).structuredContent?.summary).toBeNull()

    await mcp.testDb.db.update(taskRows).set({ authorId: ids.e3, responsibleId: ids.e3 }).where(eq(taskRows.id, snapshots[0]!.taskId))
    const [root] = await mcp.testDb.db.update(users).set({ isDirectionRoot: true }).where(eq(users.id, ids.d1)).returning()
    const reduced = await mcp.tool('m1', tool, { period, cursor })
    const masked = { ...snapshots[1], authorName: `${root!.firstName} ${root!.lastName}`, after_previous_summary: true }
    expect(reduced.structuredContent).toMatchObject({ summary: { tasks: [masked], total_tasks: 1,
      by_assignee: [{ id: ids.e1, count: 1 }] }, next_cursor: null })
    expect(text(reduced)).toContain('После прошлой сводки')
    expect(text(reduced)).toContain('Сотрудник — 1')
    expect(JSON.stringify(reduced)).not.toContain('Первый результат')
    expect(JSON.stringify(reduced)).not.toContain('Исходный постановщик')
  })
})
