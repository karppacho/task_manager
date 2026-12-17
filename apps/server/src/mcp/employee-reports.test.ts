import { randomUUID } from 'node:crypto'
import type { EmployeeEfficiencyDto } from '@task-manager/shared/model'
import { eq, inArray } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { dailyReportDays, dailyReportOwnItems, taskEvents, tasks, users } from '../db/schema'
import { grantPerson } from '../test/rights'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('MCP employee reports and efficiency', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const daily = 'get_daily_reports'
  const efficiency = 'get_efficiency'
  const reportDate = '2026-11-18'
  const date = { from: reportDate, to: reportDate }
  const timestamp = new Date(`${reportDate}T15:00:00Z`)
  const db = () => mcp.testDb.db

  function report(userId: string, reportDay = reportDate) {
    return { userId, date: reportDay, remindedAt: timestamp, reportId: randomUUID(),
      messageId: randomUUID(), version: 1, updatedAt: timestamp }
  }

  it('returns submitted reports to their author and actual managers, filtering task details against current access', async () => {
    const { ids } = mcp.company
    const [worked, privateTask, own, deleted] = await db().insert(tasks).values([
      { title: 'Видимая работа', authorId: ids.m1, responsibleId: ids.e1, dueDate: reportDate, status: 'done', completedAt: timestamp },
      { title: 'Закрытая чужая задача', authorId: ids.e3, responsibleId: ids.e3, dueDate: reportDate,
        visibility: 'private', status: 'done', completedAt: timestamp },
      { title: 'Своё дело', authorId: ids.e1, responsibleId: ids.e1, dueDate: reportDate,
        visibility: 'private', status: 'done', completedAt: timestamp },
      { title: 'Удалённое своё дело', authorId: ids.e1, responsibleId: ids.e1, dueDate: reportDate },
    ]).returning()
    const ownId = randomUUID()
    const deletedItemId = randomUUID()
    const lostTaskId = randomUUID()
    const [day] = await db().insert(dailyReportDays).values([
      { ...report(ids.e1), ownItemIds: [ownId, deletedItemId], workedTasks: [
        { id: worked!.id, title: worked!.title },
        { id: privateTask!.id, title: privateTask!.title },
        { id: lostTaskId, title: 'Найден только старый снимок' },
      ] },
      { userId: ids.e1, date: '2026-11-17', remindedAt: timestamp },
      report(ids.z),
    ]).returning()
    await db().insert(dailyReportOwnItems).values([
      { dayId: day!.id, itemId: ownId, taskId: own!.id, title: own!.title, dueDate: reportDate, status: 'completed' },
      { dayId: day!.id, itemId: deletedItemId, taskId: deleted!.id, title: deleted!.title, dueDate: reportDate, status: 'active' },
    ])
    await db().delete(tasks).where(eq(tasks.id, deleted!.id))

    const self = await mcp.chatgpt.tool('e1', daily, { ...date, from: '2026-11-17' })
    expect(self.structuredContent).toEqual({ employee: { id: ids.e1, name: 'E1 Тестов',
      url: 'https://tasks.example.test/?s=chats&c=daily-reports' }, from: '2026-11-17', to: reportDate,
      reports: [{ date: reportDate, updated_at: timestamp.toISOString(), continued: false, has_more_details: false,
        worked_tasks: [{ task_id: worked!.id, title: worked!.title, url: `https://tasks.example.test/?task=${worked!.id}` }],
        own_items: [{ task_id: own!.id, title: own!.title, status: 'completed', due_date: reportDate,
          url: `https://tasks.example.test/?task=${own!.id}` }] }], next_cursor: null })
    expect(text(self)).toContain('завершено')
    const manager = await mcp.chatgpt.tool('d1', daily, { ...date, employee: 'Тестов E1' })
    expect(manager.structuredContent).toMatchObject({ employee: {
      id: ids.e1, url: `https://tasks.example.test/?employee=${ids.e1}&employeeTab=profile`,
    }, reports: self.structuredContent!.reports })
    const web = await mcp.company.call('d1', 'GET', '/api/daily-reports/history/' + ids.e1)
    expect(web.statusCode).toBe(200)
    expect(web.body).toContain(worked!.title)
    for (const hidden of [privateTask!.id, privateTask!.title, deleted!.id, deleted!.title, lostTaskId, 'Найден только старый снимок']) {
      expect(web.body).not.toContain(hidden)
      expect(JSON.stringify(manager)).not.toContain(hidden)
      expect(JSON.stringify(self)).not.toContain(hidden)
    }
    await grantPerson(db(), ids.e2, { see_pulse: true })
    try {
      for (const viewer of ['e2', 'm2', 'adm'] as const) {
        const denied = await mcp.tool(viewer, daily, { ...date, employee: ids.e1 })
        expect(denied).toMatchObject({ isError: true, structuredContent: { category: 'not_found' } })
        expect(JSON.stringify(denied)).not.toContain(worked!.title)
      }
    } finally {
      await grantPerson(db(), ids.e2, { see_pulse: false })
    }
    expect((await mcp.tool('o', daily, { ...date, employee: 'z' })).structuredContent?.reports)
      .toMatchObject([{ date: reportDate, worked_tasks: [], own_items: [] }])
    expect((await mcp.tool('e1', daily, { from: '2026-10-17', to: reportDate })).structuredContent)
      .toMatchObject({ category: 'validation', field: 'from' })
    expect((await mcp.tool('e1', daily, { ...date, from: '2026-11-19' })).isError).toBe(true)
  })

  it('continues a long report and then older dates without leaking revoked rows or accepting another viewer’s cursor', async () => {
    const { ids } = mcp.company
    const older = '2026-11-19'
    const newer = '2026-11-20'
    const refs = await db().insert(tasks).values(Array.from({ length: 26 }, (_, index) => ({
      title: `Длинный отчёт ${index}`, authorId: ids.m1, responsibleId: ids.e2, dueDate: newer, visibility: 'private' as const,
    }))).returning({ id: tasks.id, title: tasks.title })
    refs.sort((a, b) => a.id.localeCompare(b.id))
    await db().insert(dailyReportDays).values([
      { ...report(ids.e2, newer), workedTasks: refs },
      report(ids.e2, older),
    ])
    const filters = { employee: 'e2', from: older, to: newer, limit: 1 }
    const first = await mcp.tool('m1', daily, filters)
    const cursor = first.structuredContent!.next_cursor as string
    expect(cursor).toEqual(expect.any(String))
    const [firstReport] = first.structuredContent!.reports
    expect(firstReport).toMatchObject({ date: newer, continued: false, has_more_details: true })
    expect(firstReport.worked_tasks.map((entry: { task_id: string }) => entry.task_id))
      .toEqual(refs.slice(0, 24).map(task => task.id))

    await db().update(tasks).set({ authorId: ids.e3, responsibleId: ids.e3 }).where(inArray(tasks.id, [refs[0]!.id, refs[24]!.id]))
    const next = await mcp.tool('m1', daily, { ...filters, cursor })
    expect(next.structuredContent?.reports).toMatchObject([{ date: newer, continued: true, has_more_details: false,
      worked_tasks: [{ task_id: refs[25]!.id }] }])
    expect(JSON.stringify(next)).not.toContain(refs[24]!.id)
    const remainder = await mcp.tool('m1', daily, { ...filters, cursor: next.structuredContent!.next_cursor })
    expect(remainder.structuredContent).toMatchObject({ reports: [{ date: older }], next_cursor: null })
    expect((await mcp.tool('d1', daily, { ...filters, cursor })).structuredContent)
      .toMatchObject({ category: 'validation', field: 'cursor' })
    expect((await mcp.tool('m1', daily, { ...filters, from: reportDate, cursor })).isError).toBe(true)

    await db().update(users).set({ managerId: ids.m2 }).where(eq(users.id, ids.e2))
    try {
      expect((await mcp.tool('m1', daily, { ...filters, cursor })).structuredContent).toMatchObject({ category: 'not_found' })
    } finally {
      await db().update(users).set({ managerId: ids.m1 }).where(eq(users.id, ids.e2))
    }
  })

  it('gets the same bounds and counts as the application and distinguishes zero percent from unavailable data', async () => {
    const { ids } = mcp.company
    const [late, open] = await db().insert(tasks).values([
      { title: 'Принятая просроченная сдача', authorId: ids.m1, responsibleId: ids.e1, dueDate: '2000-01-03' },
      { title: 'Открытая просрочка', authorId: ids.m1, responsibleId: ids.e1, dueDate: '2000-01-03' },
    ]).returning()
    const submit = await mcp.company.call('e1', 'POST', `/api/tasks/${late!.id}/transition`, { to: 'done' })
    expect(submit.statusCode).toBe(200)
    const events = await db().select().from(taskEvents).where(eq(taskEvents.taskId, late!.id))
    const accept = await mcp.company.call('m1', 'POST', `/api/tasks/${late!.id}/review`, {
      action: 'accept', submissionEventId: events.find(event => event.type === 'task_submitted')!.id,
    })
    expect(accept.statusCode).toBe(200)

    const pulse = await mcp.company.call('m1', 'GET', '/api/pulse/efficiency')
    expect(pulse.statusCode).toBe(200)
    const { from, to, people } = pulse.json<EmployeeEfficiencyDto>()
    const { percent, accepted, firstOnTime, reworkedOnTime, late: lateCount, overdue } = people.find(person => person.userId === ids.e1)!
    expect({ percent, accepted, overdue }).toEqual({ percent: 0, accepted: 1, overdue: 1 })
    const self = await mcp.chatgpt.tool('e1', efficiency, { employee: 'я' })
    expect(self.structuredContent).toEqual({ from, to, people: [{
      id: ids.e1, name: 'E1 Тестов', url: `https://tasks.example.test/?employee=${ids.e1}&employeeTab=profile`,
      percent, accepted, first_on_time: firstOnTime, reworked_on_time: reworkedOnTime, late: lateCount, overdue, low_sample: true,
    }], next_cursor: null })
    expect((await mcp.tool('m1', efficiency, { employee: ids.e1 })).structuredContent).toEqual(self.structuredContent)
    expect(text(self)).toContain('0% (мало данных)')
    expect(JSON.stringify(self)).not.toContain(open!.title)
    expect((await mcp.tool('e2', efficiency)).structuredContent?.people).toMatchObject([{ id: ids.e2, percent: null, accepted: 0, low_sample: false }])
    expect((await mcp.tool('e2', efficiency, { employee: 'e1' })).structuredContent).toMatchObject({ category: 'not_found' })
    expect((await mcp.tool('e1', efficiency, { from })).structuredContent).toMatchObject({ category: 'validation' })
  })

  it('paginates the current Pulse audience and rechecks the right after a cursor was issued', async () => {
    const { ids } = mcp.company
    await grantPerson(db(), ids.e2, { see_pulse: true })
    try {
      expect((await mcp.tool('e2', efficiency, { employee: ids.e1 })).structuredContent?.people).toMatchObject([{ id: ids.e1 }])
      const first = await mcp.tool('e2', efficiency, { limit: 1 })
      const cursor = first.structuredContent!.next_cursor as string
      expect(cursor).toEqual(expect.any(String))
      const next = await mcp.tool('e2', efficiency, { limit: 1, cursor })
      expect(next.structuredContent?.people).toHaveLength(1)
      expect(next.structuredContent?.people[0].id).not.toBe(first.structuredContent?.people[0].id)
      expect((await mcp.tool('m1', efficiency, { cursor })).structuredContent).toMatchObject({ category: 'validation', field: 'cursor' })

      await grantPerson(db(), ids.e2, { see_pulse: false })
      expect((await mcp.tool('e2', efficiency, { employee: ids.e1 })).isError).toBe(true)
      const revoked = await mcp.tool('e2', efficiency, { cursor })
      expect(revoked.structuredContent?.people.every((person: { id: string }) => person.id === ids.e2)).toBe(true)
      expect(revoked.structuredContent?.next_cursor).toBeNull()
    } finally {
      await grantPerson(db(), ids.e2, { see_pulse: false })
    }
  })
})
