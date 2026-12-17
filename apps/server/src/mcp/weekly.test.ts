import { randomUUID } from 'node:crypto'
import { moscowParts, type LoadLevel, type WorkspaceDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { beforeAll, describe, expect, it } from 'vitest'
import { colleaguePolls, colleaguePollTally, tasks, users, weeklyRatingPublications } from '../db/schema'
import { weekBounds } from '../modules/rating/calc'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('weekly tools through MCP', { timeout: 30_000 }, () => {
  const h = useMcp()
  const week = weekBounds(moscowParts(new Date()).date)
  beforeAll(async () => {
    await h.testDb.db.update(users).set({ isDirectionRoot: true }).where(eq(users.id, h.company.ids.d1))
  })

  it('returns the published snapshot for the viewer, including a poll winner without ranked rows', async () => {
    const { ids } = h.company
    expect((await h.tool('e1', 'get_weekly_awards')).structuredContent).toEqual({ awards: null })
    await h.testDb.db.insert(weeklyRatingPublications).values([
      { weekFrom: week.from, audienceKey: ids.d1, publishedAt: new Date(), payload: { ...week, rows: [], colleagues: { userId: ids.e2 } } },
      { weekFrom: week.from, audienceKey: 'company', publishedAt: new Date(), payload: { ...week, rows: [{ userId: ids.e3, points: 12, place: 1 }] } },
    ])
    const awards = await h.tool('e1', 'get_weekly_awards')
    expect(awards.structuredContent?.awards).toMatchObject({ rows: [], colleagues_winner: { id: ids.e2, name: 'E2 Тестов' } })
    expect(text(awards)).toContain('E2 Тестов')
    expect(JSON.stringify(awards)).not.toContain(ids.e3)
    expect((await h.tool('o', 'get_weekly_awards')).structuredContent?.awards).toMatchObject({ rows: [{ id: ids.e3, place: 1, points: 12 }], colleagues_winner: null })
  })

  it('binds the ballot to the selected poll and credits one anonymous vote during simultaneous retries', async () => {
    const { ids } = h.company
    expect((await h.tool('e1', 'get_colleague_poll')).structuredContent).toEqual({ poll: null })
    const [row] = await h.testDb.db.insert(colleaguePolls).values({ weekFrom: week.from }).returning()
    const poll_id = row!.id
    const open = await h.tool('e1', 'get_colleague_poll')
    expect(open.structuredContent?.poll).toMatchObject({ id: poll_id, voted: false })
    const candidates = open.structuredContent?.poll.candidates.map((p: { id: string }) => p.id)
    expect(candidates).toContain(ids.e2)
    for (const hidden of [ids.e1, ids.e3, ids.x]) expect(candidates).not.toContain(hidden)
    expect(text(open)).toContain(ids.e2)
    const vote = (candidate_id: string, pollId = poll_id) => h.tool('e1', 'vote_for_colleague', { poll_id: pollId, candidate_id })
    const stale = await vote(ids.e2, randomUUID())
    expect(stale.structuredContent?.code).toBe('conflict')
    expect(text(stale)).toContain('другой опрос')
    expect((await vote(ids.e1)).structuredContent?.code).toBe('forbidden')
    expect((await vote(ids.e3)).structuredContent?.code).toBe('validation')
    const results = await Promise.all([vote(ids.e2), vote(ids.e2)])
    expect(results.filter(r => !r.isError)).toHaveLength(1)
    expect(results.find(r => !r.isError)?.structuredContent).toEqual({ poll_id, voted: true })
    expect(text(results.find(r => r.isError)!)).toContain('уже проголосовали')
    const [count] = await h.testDb.db.select({ votes: colleaguePollTally.votes }).from(colleaguePollTally).where(eq(colleaguePollTally.candidateId, ids.e2))
    expect(count?.votes).toBe(1)
    const voted = await h.tool('e1', 'get_colleague_poll')
    expect(voted.structuredContent?.poll).toMatchObject({ voted: true, candidates: [], winner: null })
    expect(JSON.stringify(voted)).not.toContain(ids.e2)
    await h.testDb.db.update(colleaguePolls).set({ closedAt: new Date() }).where(eq(colleaguePolls.id, poll_id))
    expect((await h.tool('e2', 'vote_for_colleague', { poll_id, candidate_id: ids.e1 })).isError).toBe(true)
  })

  it('shows the same brief workload at 5, 6, 12 and 13 points across directions without revealing private tasks', async () => {
    const { ids } = h.company
    const privateTask = { title: 'Приватная задача E3', authorId: ids.e3, responsibleId: ids.e3, visibility: 'private' as const, dueDate: '2099-01-15' }
    const expectWorkload = async (level: LoadLevel, label: string) => {
      const [mcp, brief, workspace] = await Promise.all([
        h.tool('e1', 'get_brief_workloads', { person_ids: [ids.e3, ids.x] }),
        h.company.call('e1', 'GET', '/api/pulse/brief-workloads'),
        h.company.call('e1', 'GET', '/api/workspace'),
      ])
      expect(mcp.structuredContent).toEqual({ people: [{ id: ids.e3, name: 'E3 Тестов', workload: level }] })
      expect(text(mcp)).toBe(`E3 Тестов (${ids.e3}) — ${label}`)
      expect(brief.statusCode, brief.body).toBe(200)
      expect(workspace.statusCode, workspace.body).toBe(200)
      const levels = brief.json<Record<string, LoadLevel>>()
      expect(levels[ids.e3]).toBe(level)
      expect(levels).not.toHaveProperty(ids.x)
      const snapshot = workspace.json<WorkspaceDto>()
      expect(snapshot.briefWorkloads).toEqual(levels)
      expect(snapshot.tasks.map(task => task.title)).not.toContain(privateTask.title)
    }

    await expectWorkload('free', 'Свободен')
    await h.testDb.db.insert(tasks).values([{ ...privateTask, priority: 'hot' }, privateTask, privateTask])
    await expectWorkload('free', 'Свободен') // 3 + 1 + 1 = 5
    await h.testDb.db.insert(tasks).values(privateTask)
    await expectWorkload('busy', 'Загружен') // 6
    const overdue = { ...privateTask, dueDate: '2000-01-01' }
    await h.testDb.db.insert(tasks).values([overdue, overdue, overdue])
    await expectWorkload('busy', 'Загружен') // 6 + 3 × 2 = 12
    const [extra] = await h.testDb.db.insert(tasks).values(privateTask).returning({ id: tasks.id })
    await expectWorkload('overloaded', 'Перегружен') // 13

    const completed = await h.company.call('e3', 'POST', `/api/tasks/${extra!.id}/transition`, { to: 'done' })
    expect(completed.statusCode, completed.body).toBe(200)
    expect(completed.json().status).toBe('done')
    await expectWorkload('busy', 'Загружен') // 12 again
    expect((await h.tool('e1', 'get_brief_workloads', { person_ids: [] })).structuredContent).toEqual({ people: [] })
  })
})
