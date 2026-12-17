import { randomUUID } from 'node:crypto'
import { moscowParts } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { dailyReportDays, taskAdditionalResponsibles, taskProgressEntries, taskProgressModes, tasks } from '../db/schema'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('MCP staged tasks and team summary', { timeout: 45_000 }, () => {
  const mcp = useMcp()
  const date = '2026-03-16'
  const range = { from: date, to: '2026-03-17' }
  const time = new Date(date + 'T09:00:00Z')
  const summary = 'get_team_summary'

  it('uses the same task progress through MCP and HTTP, and refuses writes to other dates or by non-responsibles', async () => {
    const { ids } = mcp.company
    const [row] = await mcp.testDb.db.insert(tasks).values({
      authorId: ids.m1, responsibleId: ids.e1, title: 'Отметка через ассистента', dueDate: '2099-01-14', visibility: 'private',
    }).returning()
    const task = { task_id: row!.id }
    const request_id = randomUUID()
    const today = moscowParts(new Date()).date
    const set = 'set_task_progress'
    const get = 'get_task_progress'
    expect((await mcp.tool('e3', get, task)).structuredContent?.code).toBe('not_found')
    expect((await mcp.tool('e1', set, { ...task, request_id, date: '2000-01-01', enabled: true })).structuredContent?.code).toBe('conflict')
    for (const change of [{}, { percent: 101 }, { enabled: false, percent: 40 }, { percent: 1.5 }, { bogus: 1 }]) {
      expect((await mcp.tool('e1', set, { ...task, request_id, date: today, ...change })).isError).toBe(true)
    }
    const args = { ...task, request_id, date: today, enabled: true, percent: 26 }
    expect((await mcp.tool('m1', set, args)).structuredContent?.code).toBe('forbidden')
    expect((await mcp.chatgpt.tool('e1', set, args)).structuredContent).toMatchObject({
      enabled: true, history: [{ date: today, percent: 26, recorded_by: ids.e1 }],
    })
    const next = await mcp.tool('e1', set, { ...task, request_id: randomUUID(), date: today, percent: 60 })
    expect(next.structuredContent?.history).toHaveLength(1)
    const retry = await mcp.chatgpt.tool('e1', set, args)
    expect(retry.structuredContent).toEqual({ repeated: true })
    const web = await mcp.company.call('e1', 'GET', '/api/tasks/' + row!.id + '/progress')
    expect(web.json()).toMatchObject({ enabled: true, history: [{ date: today, percent: 60 }] })
    expect((await mcp.tool('m1', get, task)).structuredContent).toMatchObject({ can_record: false, history: [{ percent: 60 }] })
  })

  it('separates reports, pending replies, visible completions and progress without reading other branches', async () => {
    const { db } = mcp.testDb
    const { ids } = mcp.company
    const common = { authorId: ids.m1, responsibleId: ids.e1, dueDate: date, createdAt: time }
    const [staged, still, empty, closed, secret, later, declined] = await db.insert(tasks).values([
      { ...common, title: 'Движение' }, { ...common, title: 'Стабильно' }, { ...common, title: 'Без отметки' },
      { ...common, title: 'Завершено', status: 'done', completedAt: new Date('2026-03-15T21:00:00Z'), createdAt: new Date('2026-03-14T20:00:00Z') },
      { ...common, title: 'Другая ветка', authorId: ids.e3, responsibleId: ids.e3, visibility: 'private' },
      { ...common, title: 'Включена позже' }, { ...common, title: 'Отклонена', declinedAt: time, declineComment: 'Нет' },
    ]).returning()
    await db.insert(taskAdditionalResponsibles).values({ taskId: staged!.id, userId: ids.e2 })
    await db.insert(taskProgressModes).values([staged!, still!, empty!, later!, declined!].map(task => ({
      taskId: task.id, enabled: true, changedAt: task === later ? new Date('2026-03-17T21:00:00Z') : time,
    })))
    await db.insert(taskProgressEntries).values([staged!, still!].flatMap(task =>
      [['2026-03-15', 40], [date, task === staged ? 65 : 40], ['2026-03-18', 99]].map(([day, pct]) => ({
        taskId: task.id, date: String(day), percent: Number(pct), recordedBy: ids.e1, recordedAt: new Date(day + 'T13:00:00Z'),
      }))))
    await db.insert(dailyReportDays).values([
      { userId: ids.e1, date, remindedAt: time, reportId: randomUUID(), messageId: randomUUID(), version: 1, updatedAt: time,
        workedTasks: [staged!, secret!].map(task => ({ id: task.id, title: task.title })) },
      { userId: ids.e1, date: range.to, remindedAt: time },
    ])
    const answer = await mcp.chatgpt.tool('m1', summary, range)
    expect(text(answer)).not.toContain('Другая ветка')
    expect(answer.structuredContent).toMatchObject({ total_people: 3, next_cursor: null })
    const employee = answer.structuredContent!.people.find((row: {user_id: string}) => row.user_id === ids.e1)
    expect(employee).toMatchObject({ submitted_dates: [date], awaiting_report_dates: [range.to],
      reported_items: 1, report_examples: [{ title: 'Движение' }], completed: 1, completed_examples: [{ date, task_id: closed!.id }],
      staged: 3, unchanged: 1, without_updates: 1 })
    expect(employee.progress_examples).toContainEqual(expect.objectContaining({ title: 'Движение', before_percent: 40, end_percent: 65, days_recorded: 1, changed: true }))
    expect(answer.structuredContent!.people).toContainEqual(expect.objectContaining({ user_id: ids.e2, staged: 1 }))
    for (const who of ['adm', 'e2', 'm2'] as const) {
      const other = await mcp.tool(who, summary, range)
      expect(other.structuredContent!.people.map((p: {user_id: string}) => p.user_id)).not.toContain(ids.e1)
    }
  })

  it('scopes cursors to viewer and dates, covers all active people once and rejects invalid intervals', async () => {
    const ids = new Set<string>()
    let cursor: string | null = null
    do {
      const result = await mcp.tool('o', summary, { ...range, limit: 4, ...(cursor ? { cursor } : {}) })
      expect(result.structuredContent?.total_people).toBe(11)
      for (const p of result.structuredContent!.people) {
        expect(ids.has(p.user_id)).toBe(false)
        ids.add(p.user_id)
      }
      cursor = result.structuredContent!.next_cursor
      if (cursor) {
        expect((await mcp.tool('e2', summary, { ...range, cursor })).isError).toBe(true)
        expect((await mcp.tool('o', summary, { ...range, to: date, cursor })).isError).toBe(true)
      }
    } while (cursor)
    expect(ids.size).toBe(11)
    expect(ids.has(mcp.company.ids.x)).toBe(false)
    for (const args of [{ from: date, to: '2026-04-16' }, { from: range.to, to: date }, { ...range, employee: 'e1' }]) {
      expect((await mcp.tool('o', summary, args)).isError).toBe(true)
    }
  })
})
