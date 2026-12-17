import type { Task } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { tasks } from '../db/schema'
import { summaryText, summarizeDay } from '../modules/telegram/summary'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { buildOrg } from '@task-manager/shared/model'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

vi.setConfig({ hookTimeout: 60_000 })

const DAY = '2020-01-11'

describe('the day summary text', () => {
  const task = (over: Partial<Task>): Task =>
    ({
      id: 't1', parentId: null, title: 'Отчёт <1>', description: '', authorId: 'a', responsibleId: 'r', coexecutorIds: [], status: 'in_progress', priority: 'medium',
      dueDate: '2020-01-10', dueTime: null, startDate: null, requiresDocument: false, cancelled: false, createdAt: '', updatedAt: '', completedAt: null, seenAt: null,
      startedAt: null, declinedAt: null, declineComment: null, attachmentCount: 0, checklist: { done: 0, total: 0 }, subtasks: { done: 0, total: 0 }, commentCount: 0, ...over,
    }) as Task
  const org = buildOrg([{ id: 'a', role: 'member', managerId: null, disabled: false }, { id: 'r', role: 'member', managerId: 'a', disabled: false }])

  it('reads the same in Telegram (HTML) and for the assistant (text)', () => {
    const summary = summarizeDay({
      tasks: [task({}), task({ id: 't2', title: 'Готово', status: 'done', completedAt: '2020-01-11T10:00:00Z', dueDate: '2020-01-12' })],
      org,
      viewerId: 'a',
      viewerIsOwner: false,
      now: new Date('2020-01-11T12:00:00Z'),
      date: DAY,
    })
    const plain = summaryText(summary, () => 'Иван Петров', 'https://x.test', 'text')
    const html = summaryText(summary, () => 'Иван Петров', 'https://x.test', 'html')
    expect(plain).toContain('Завершено (1)')
    expect(plain).toContain('Просрочено (1)')
    expect(plain).toContain('https://x.test/?task=t2')
    expect(html).toContain('Отчёт &lt;1&gt;')
    expect(html.replace(/<\/?b>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>')).toBe(plain)
  })

  it('says so when there is nothing', () => {
    const summary = summarizeDay({ tasks: [], org, viewerId: 'a', viewerIsOwner: false, now: new Date('2020-01-11T12:00:00Z'), date: DAY })
    expect(summaryText(summary, () => '', 'https://x.test', 'text')).toContain('Ничего нового')
  })
})

describe.skipIf(!TEST_DATABASE_URL)('daily_summary', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const id = (who: Person) => mcp.company.ids[who]
  const ok = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const ids = (list: { id: string }[]) => list.map((t) => t.id).sort()

  async function make(author: Person, responsible: Person, title: string, overdue = false): Promise<string> {
    const created = await mcp.company.call(author, 'POST', '/api/tasks', { title, responsibleId: id(responsible), dueDate: TOMORROW })
    expect(created.statusCode, created.body).toBe(201)
    const taskId = created.json<Task>().id
    if (overdue) await mcp.testDb.db.update(tasks).set({ dueDate: '2020-01-10' }).where(eq(tasks.id, taskId))
    else {
      expect((await mcp.company.call(responsible, 'POST', `/api/tasks/${taskId}/transition`, { to: 'in_progress' })).statusCode).toBe(200)
      expect((await mcp.company.call(responsible, 'POST', `/api/tasks/${taskId}/transition`, { to: 'done' })).statusCode).toBe(200)
      const details = (await mcp.company.call(author, 'GET', `/api/tasks/${taskId}`)).json()
      expect(details.task.status).toBe('review')
      expect((await mcp.company.call(author, 'POST', `/api/tasks/${taskId}/review`, {
        action: 'accept', submissionEventId: details.currentSubmission.eventId,
      })).statusCode).toBe(200)
    }
    return taskId
  }

  it('lists what the person sees as completed today and overdue on the day, with links', async () => {
    const doneByE1 = await make('m1', 'e1', 'Закрыта сотрудником')
    const doneByM1 = await make('d1', 'm1', 'Закрыта руководителем')
    const lateE1 = await make('m1', 'e1', 'Просрочена у сотрудника', true)
    const lateM1 = await make('d1', 'm1', 'Просрочена у руководителя', true)

    // The employee: only the tasks that are theirs.
    const e1 = ok(await mcp.tool('e1', 'daily_summary'))
    expect(ids(e1.completed)).toEqual([doneByE1])
    expect(e1.completed[0].url).toBe(`https://tasks.example.test/?task=${doneByE1}`)
    expect(ids(ok(await mcp.tool('e1', 'daily_summary', { date: DAY })).overdue)).toEqual([lateE1])
    const e1Text = text(await mcp.tool('e1', 'daily_summary'))
    expect(e1Text).toContain('Закрыта сотрудником')
    expect(e1Text).toContain(`/?task=${doneByE1}`)
    expect(e1Text).not.toContain('Закрыта руководителем')

    // The manager sees his branch: both of the done ones, both of the late ones.
    expect(ids(ok(await mcp.tool('m1', 'daily_summary')).completed)).toEqual([doneByE1, doneByM1].sort())
    expect(ids(ok(await mcp.tool('m1', 'daily_summary', { date: DAY })).overdue)).toEqual([lateE1, lateM1].sort())

    // The owner: only what concerns the directors.
    expect(ids(ok(await mcp.tool('o', 'daily_summary')).completed)).toEqual([doneByM1])
    expect(ids(ok(await mcp.tool('o', 'daily_summary', { date: DAY })).overdue)).toEqual([lateM1])

    // Another branch sees none of it.
    const e3 = ok(await mcp.tool('e3', 'daily_summary'))
    expect(e3.completed).toEqual([])
    expect(text(await mcp.tool('e3', 'daily_summary', { date: DAY }))).toContain('Ничего нового')
  })

  it('is read-only', async () => {
    const listed = await mcp.tools()
    expect(listed.find((t) => t.name === 'daily_summary')!.annotations).toMatchObject({ readOnlyHint: true })
    expect(listed.find((t) => t.name === 'daily_summary')!.description).toMatch(/сводка за день/i)
  })
})
