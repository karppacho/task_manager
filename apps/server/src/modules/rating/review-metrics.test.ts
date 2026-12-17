import { randomUUID } from 'node:crypto'
import { moscowParts, type PulseDto, type PulsePersonDto, type RatingDto, type TaskDetailsDto } from '@task-manager/shared/model'
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { taskCoexecutors, taskEvents, tasks } from '../../db/schema'
import { TEST_DATABASE_URL } from '../../test/test-db'
import { text, useMcp, type ToolResult } from '../../mcp/test-helpers'

const NOW = new Date('2026-11-11T12:00:00+03:00')
const at = (day: string, time = '12:00') => new Date(`${day}T${time}:00+03:00`)

describe.skipIf(!TEST_DATABASE_URL)('review metrics API / MCP with full immutable history', { timeout: 30_000 }, () => {
  beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  const mcp = useMcp()
  afterAll(() => vi.useRealTimers())
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  const success = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  let taskId: string
  let submissionEventId: string

  beforeEach(async () => {
    await db().delete(tasks)
    const firstId = randomUUID()
    submissionEventId = randomUUID()
    const [row] = await db().insert(tasks).values({
      title: 'Метрики приёмки', authorId: ids().m1, responsibleId: ids().e1, status: 'review', priority: 'hot',
      dueDate: '2026-10-19', dueTime: '18:00', createdAt: at('2026-10-19', '09:00'),
      startedAt: at('2026-10-19', '17:00'), lastSubmittedAt: at('2026-10-22', '14:00'),
    }).returning()
    taskId = row!.id
    await db().insert(taskCoexecutors).values({ taskId, userId: ids().e2 })
    await db().insert(taskEvents).values([
      { taskId, actorId: ids().m1, type: 'task_created', payload: { responsibleId: ids().e1 }, at: at('2026-10-19', '09:00') },
      { id: firstId, taskId, actorId: ids().e1, type: 'task_submitted', payload: { reviewRequired: true }, at: at('2026-10-19', '17:00') },
      { taskId, actorId: ids().m1, type: 'task_returned', payload: { submissionEventId: firstId, comment: 'Дополнить' }, at: at('2026-10-22', '12:00') },
      { id: submissionEventId, taskId, actorId: ids().e1, type: 'task_submitted', payload: { reviewRequired: true }, at: at('2026-10-22', '14:00') },
      ...Array.from({ length: 110 }, () => ({ taskId, type: 'task_updated', payload: {}, at: at('2026-10-23') })),
    ])
  })

  async function rating(date = '2026-10-22') {
    const response = await mcp.company.call('e1', 'GET', `/api/rating?at=${date}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<RatingDto>()
  }
  async function pulse(date = '2026-10-22') {
    const response = await mcp.company.call('m1', 'GET', `/api/pulse/${ids().e1}?at=${date}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json<PulsePersonDto>()
  }

  it('loads review history beyond the card limit and excludes review from all current load entrypoints', async () => {
    const detail = (await mcp.company.call('m1', 'GET', `/api/tasks/${taskId}`)).json<TaskDetailsDto>()
    expect(detail.events).toHaveLength(100)
    expect(detail.events.some(event => event.id === submissionEventId)).toBe(false)
    expect(detail.currentSubmission?.eventId).toBe(submissionEventId)
    expect((await rating()).rows).toContainEqual(expect.objectContaining({ userId: ids().e1, points: -10, done: 0 }))
    expect((await pulse()).person).toMatchObject({
      now: { inWork: 0, waiting: 0, overdue: 0 }, load: { score: 0, open: 0 },
      period: { done: 0, reopened: 1, reactions: 1, avgReactionMinutes: 480 },
    })
    expect(success(await mcp.tool('m1', 'who_is_busy')).people).toEqual([])
    const all = (await mcp.company.call('m1', 'GET', '/api/pulse?at=2026-10-22')).json<PulseDto>()
    expect(all.people.find(person => person.userId === ids().e2)!.period.done).toBe(0)
  })

  it('actual acceptance backdates rating and Pulse to the last submission across weeks and keeps API/MCP parity', async () => {
    const accepted = await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId })
    expect(accepted.statusCode, accepted.body).toBe(200)
    const apiRating = await rating()
    expect(apiRating.rows).toContainEqual(expect.objectContaining({ userId: ids().e1, points: -7, done: 1, doneOnTime: 0 }))
    expect(success(await mcp.tool('e1', 'get_rating', { at: '2026-10-22' }))).toEqual(apiRating)
    const apiPulse = await pulse()
    expect(apiPulse.person.period).toMatchObject({ done: 1, doneOnTime: 0, reopened: 1, avgCompletionMinutes: 600, reactions: 1 })
    expect(success(await mcp.tool('m1', 'get_person_pulse', { person: ids().e1, at: '2026-10-22' }))).toEqual(apiPulse)
    const pulseApi = await mcp.company.call('m1', 'GET', '/api/pulse?at=2026-10-22')
    expect(success(await mcp.tool('m1', 'get_pulse', { at: '2026-10-22' }))).toEqual(pulseApi.json())
    expect((await pulse('2026-11-11')).person.period.done).toBe(0)
    expect((await rating('2026-11-11')).rows.find(row => row.userId === ids().e1)).toBeUndefined()
    expect((await mcp.company.call('e2', 'GET', `/api/pulse/${ids().e1}?at=2026-10-22`)).statusCode).toBe(404)
    expect((await mcp.tool('e2', 'get_person_pulse', { person: ids().e1, at: '2026-10-22' })).isError).toBe(true)
    const repeat = await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId })
    expect(repeat.statusCode).toBe(409)
    expect(await rating()).toEqual(apiRating)
  })

  it('cancellation during review preserves only the earned penalties and does not produce a completion', async () => {
    const cancelled = await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/transition`, { to: 'done', cancelled: true, comment: 'Работа отменена' })
    expect(cancelled.statusCode, cancelled.body).toBe(200)
    expect((await rating()).rows).toContainEqual(expect.objectContaining({ userId: ids().e1, points: -10, done: 0 }))
    expect((await pulse()).person.period).toMatchObject({ done: 0, reopened: 1, avgCompletionMinutes: null })
  })

  it('preserves a legacy done row without submission and self-completion rates the immutable submission', async () => {
    await db().delete(tasks)
    await db().insert(tasks).values({ title: 'Старая', authorId: ids().m1, responsibleId: ids().e1, status: 'done',
      dueDate: '2026-10-19', dueTime: '18:00', completedAt: at('2026-10-19', '17:00') })
    expect((await rating()).rows).toContainEqual(expect.objectContaining({ userId: ids().e1, points: 10, done: 1, doneOnTime: 1 }))
    const [self] = await db().insert(tasks).values({ title: 'Своя', authorId: ids().e1, responsibleId: ids().e1,
      dueDate: '2099-02-03', dueTime: '18:00' }).returning()
    const response = await mcp.company.call('e1', 'POST', `/api/tasks/${self!.id}/transition`, { to: 'done' })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().status).toBe('done')
    const history = await db().select().from(taskEvents).where(eq(taskEvents.taskId, self!.id))
    expect(history.map(event => event.type)).toEqual(expect.arrayContaining(['task_submitted', 'task_completed']))
    const submissionDay = moscowParts(history.find(event => event.type === 'task_submitted')!.at).date
    const apiRating = await rating(submissionDay)
    expect(apiRating.rows.filter(row => row.userId === ids().e1)).toEqual([expect.objectContaining({ points: 2, done: 1, doneOnTime: 1 })])
    expect(success(await mcp.tool('e1', 'get_rating', { at: submissionDay }))).toEqual(apiRating)
  })
})
