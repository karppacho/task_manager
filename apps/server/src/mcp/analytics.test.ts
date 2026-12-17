import { randomUUID } from 'node:crypto'
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { taskEvents, tasks, notifications, messages, checklistItems, mcpRequests } from '../db/schema'
import { loadPersonPulse, loadPulse, loadPulseForQuery, loadPersonPulseForQuery } from '../modules/pulse/service'
import { loadRating, loadRatingForQuery } from '../modules/rating/service'
import { grantPerson } from '../test/rights'
import { TEST_DATABASE_URL } from '../test/test-db'
import { authenticateAccessToken } from './oauth-store'
import { text, useMcp, type ToolResult } from './test-helpers'

const NOW = new Date('2026-11-10T21:05:00Z') // 11 November in Moscow.
const AT = '2026-10-20'
const instant = (value: string) => new Date(`${value}+03:00`)
const params = (value: Record<string, string | undefined>) => new URLSearchParams(Object.entries(value).flatMap(([key, entry]) => entry === undefined ? [] : [[key, entry]]))

describe.skipIf(!TEST_DATABASE_URL)('MCP analytics parity with the API and services (real Postgres)', { timeout: 30_000 }, () => {
  // Sessions and OAuth tokens must be issued at the same instant used by the calls below.
  beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  const mcp = useMcp()
  const db = () => mcp.testDb.db
  const ids = () => mcp.company.ids
  const success = (result: ToolResult) => {
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }
  const actor = async (who: 'e1' | 'm1' | 'o' | 'adm' = 'm1') => (await authenticateAccessToken(db(), mcp.access[who]!))!

  beforeAll(async () => {
    const [task] = await db().insert(tasks).values({
      title: 'Сверка MCP', authorId: ids().m1, responsibleId: ids().e1, status: 'done', dueDate: AT,
      createdAt: instant('2026-10-19T10:00:00'), startedAt: instant('2026-10-19T10:30:00'), completedAt: instant('2026-10-20T15:00:00'),
    }).returning()
    await db().insert(taskEvents).values([
      { taskId: task!.id, actorId: ids().m1, type: 'task_created', payload: { responsibleId: ids().e1 }, at: instant('2026-10-19T10:00:00') },
      { taskId: task!.id, actorId: ids().e1, type: 'task_started', payload: {}, at: instant('2026-10-19T10:30:00') },
      { taskId: task!.id, actorId: ids().e1, type: 'task_completed', payload: {}, at: instant('2026-10-20T15:00:00') },
    ])
  })

  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  it.each(['week', 'month'] as const)('returns the real %s rating and pulse unchanged', async period => {
    const args = { period, at: AT }
    const rating = success(await mcp.tool('e1', 'get_rating', args))
    expect(rating).toEqual(await loadRating(db(), period, AT, NOW))
    const ratingApi = await mcp.company.call('e1', 'GET', `/api/rating?period=${period}&at=${AT}`)
    expect(ratingApi.statusCode).toBe(200)
    expect(rating).toEqual(ratingApi.json())
    expect(rating.rows).toContainEqual(expect.objectContaining({ userId: ids().e1, done: 1, doneOnTime: 1 }))
    const pulse = success(await mcp.tool('m1', 'get_pulse', args))
    expect(pulse).toEqual(await loadPulse(db(), await actor(), period, AT, NOW))
    const pulseApi = await mcp.company.call('m1', 'GET', `/api/pulse?period=${period}&at=${AT}`)
    expect(pulse).toEqual(pulseApi.json())
    const one = success(await mcp.tool('m1', 'get_person_pulse', { ...args, person: 'E1' }))
    expect(one).toEqual(await loadPersonPulse(db(), await actor(), ids().e1, period, AT, NOW))
    expect(one.person.period).toMatchObject({ done: 1, doneOnTime: 1, avgReactionMinutes: 30, avgCompletionMinutes: 29 * 60 })
  })

  it.each([
    { period: 'range' as const, from: '2026-10-19', to: '2026-10-25' },
    { period: 'range' as const, from: '2026-10-01', to: '2026-10-31' },
    { period: 'range' as const, from: '2026-01-01', to: '2026-12-31' },
    { period: 'range' as const, from: '2026-10-20', to: '2026-10-20' },
    { period: 'all' as const },
  ])('keeps explicit ranges/all identical across HTTP, MCP and fact services: %j', async args => {
    const query = params(args)
    const rating = success(await mcp.tool('e1', 'get_rating', args))
    expect(rating).toEqual(await loadRatingForQuery(db(), args, NOW, ids().e1))
    const ratingHttp = await mcp.company.call('e1', 'GET', `/api/rating?${query}`)
    expect(ratingHttp.statusCode).toBe(200)
    expect(rating).toEqual(ratingHttp.json())
    const pulse = success(await mcp.tool('m1', 'get_pulse', args))
    expect(pulse).toEqual(await loadPulseForQuery(db(), await actor(), args, NOW))
    const pulseHttp = await mcp.company.call('m1', 'GET', `/api/pulse?${query}`)
    expect(pulseHttp.statusCode).toBe(200)
    expect(pulse).toEqual(pulseHttp.json())
    const person = success(await mcp.tool('m1', 'get_person_pulse', { ...args, person: ids().e1 }))
    expect(person).toEqual(await loadPersonPulseForQuery(db(), await actor(), ids().e1, args, NOW))
    expect(person.person.now).toHaveProperty('review', 0)
    const personHttp = await mcp.company.call('m1', 'GET', `/api/pulse/${ids().e1}?${query}`)
    expect(personHttp.statusCode).toBe(200)
    expect(person).toEqual(personHttp.json())
    const hidden = await mcp.tool('e1', 'get_person_pulse', { ...args, person: ids().e3 })
    expect(hidden.structuredContent).toMatchObject({ code: 'not_found' })
    expect((await mcp.company.call('e1', 'GET', `/api/pulse/${ids().e3}?${query}`)).statusCode).toBe(404)
    if (args.period === 'all') expect(pulse).toMatchObject({ from: '2026-10-19', to: '2026-11-11' })
  })

  it('rejects mode conflicts with runtime MCP refinements and HTTP validation', async () => {
    for (const args of [
      { period: 'range' }, { period: 'range', from: '2026-10-01' },
      { period: 'range', from: '2026-10-31', to: '2026-10-01' },
      { period: 'range', from: '2026-10-01', to: '2026-10-31', at: AT },
      { period: 'all', at: AT }, { period: 'month', from: '2026-10-01', to: '2026-10-31' },
    ]) {
      for (const name of ['get_rating', 'get_pulse', 'get_person_pulse']) {
        expect((await mcp.tool('e1', name, { ...args, ...(name === 'get_person_pulse' ? { person: 'я' } : {}) })).structuredContent).toMatchObject({ code: 'validation' })
      }
      for (const path of ['/api/rating', '/api/pulse', `/api/pulse/${ids().e1}`]) expect((await mcp.company.call('e1', 'GET', `${path}?${params(args)}`)).statusCode).toBe(400)
    }
  })

  it('uses week and the current Moscow date by default; a quiet period has no rated tasks', async () => {
    const rating = success(await mcp.tool('e1', 'get_rating'))
    expect(rating).toEqual(await loadRating(db(), 'week', undefined, NOW))
    expect(rating).toMatchObject({ period: 'week', from: '2026-11-09', to: '2026-11-13', rows: [] })
    expect(rating.noTasks).not.toContain(ids().x)
    const pulse = success(await mcp.tool('e1', 'get_pulse'))
    expect(pulse).toEqual(await loadPulse(db(), await actor('e1'), 'week', undefined, NOW))
    expect(success(await mcp.tool('e1', 'get_person_pulse', { person: 'я' }))).toEqual(await loadPersonPulse(db(), await actor('e1'), ids().e1, 'week', undefined, NOW))
  })

  it.each(['e1', 'm1', 'o', 'adm'] as const)('keeps the %s visibility table and single-person API contract', async who => {
    const result = success(await mcp.tool(who, 'get_pulse', { at: AT }))
    expect(result).toEqual(await loadPulse(db(), await actor(who), 'week', AT, NOW))
    expect(result.people.map((person: { userId: string }) => person.userId)).not.toContain(ids().x)
    const one = success(await mcp.tool(who, 'get_person_pulse', { person: ids().e1, at: AT }))
    const api = await mcp.company.call(who, 'GET', `/api/pulse/${ids().e1}?at=${AT}`)
    expect(api.statusCode).toBe(200)
    expect(one).toEqual(api.json())
  })

  it('does not disclose forbidden people through IDs, names, suggestions or same-name matches', async () => {
    const missing = await mcp.tool('e1', 'get_person_pulse', { person: randomUUID(), at: AT })
    expect(missing.isError).toBe(true)
    for (const person of [ids().m1, ids().e2, ids().e3, 'M1', 'E2', 'E3', 'нет такого сотрудника']) {
      const result = await mcp.tool('e1', 'get_person_pulse', { person, at: AT })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual(missing.structuredContent)
      expect(result.structuredContent).not.toHaveProperty('person')
      expect(result.structuredContent).not.toHaveProperty('candidates')
    }
    // Everyone shares the last name, but hidden names must not enter ambiguity candidates.
    const own = success(await mcp.tool('e1', 'get_person_pulse', { person: 'Тестов', at: AT }))
    expect(own.person.userId).toBe(ids().e1)
    const ambiguous = await mcp.tool('m1', 'get_person_pulse', { person: 'Тестов', at: AT })
    expect(ambiguous.structuredContent).toMatchObject({ code: 'ambiguous_person' })
    expect(ambiguous.structuredContent!.candidates.map((entry: { id: string }) => entry.id).sort()).toEqual([ids().m1, ids().e1, ids().e2].sort())
  })

  it('keeps disabled people out of tables and name search, while an explicit ID follows the existing API', async () => {
    const named = await mcp.tool('o', 'get_person_pulse', { person: 'X', at: AT })
    expect(named.structuredContent).toMatchObject({ code: 'not_found' })
    const byId = success(await mcp.tool('o', 'get_person_pulse', { person: ids().x, at: AT }))
    const api = await mcp.company.call('o', 'GET', `/api/pulse/${ids().x}?at=${AT}`)
    expect(api.statusCode).toBe(200)
    expect(byId).toEqual(api.json())
    expect(byId).toEqual(await loadPersonPulse(db(), await actor('o'), ids().x, 'week', AT, NOW))
    expect((await mcp.tool('e3', 'get_person_pulse', { person: ids().x, at: AT })).structuredContent).toMatchObject({ code: 'not_found' })
  })

  it('applies a granted and revoked see_pulse right on the next call with the same OAuth token', async () => {
    const variants = [
      { person: ids().e1, at: AT },
      { person: ids().e1, period: 'range', from: '2026-01-01', to: '2026-12-31' },
      { person: ids().e1, period: 'all' },
    ]
    for (const args of variants) expect((await mcp.tool('e2', 'get_person_pulse', args)).structuredContent).toMatchObject({ code: 'not_found' })
    try {
      await grantPerson(db(), ids().e2, { see_pulse: true })
      for (const args of variants) expect(success(await mcp.tool('e2', 'get_person_pulse', args)).person.userId).toBe(ids().e1)
      const api = await mcp.company.call('e2', 'GET', `/api/pulse?at=${AT}`)
      expect(success(await mcp.tool('e2', 'get_pulse', { at: AT }))).toEqual(api.json())
    } finally { await grantPerson(db(), ids().e2, {}) }
    for (const args of variants) expect((await mcp.tool('e2', 'get_person_pulse', args)).structuredContent).toMatchObject({ code: 'not_found' })
  })

  it('makes no domain writes or idempotency receipts, and text retains the returned figures', async () => {
    const snapshot = async () => Promise.all([
      db().select().from(tasks), db().select().from(taskEvents), db().select().from(notifications),
      db().select().from(messages), db().select().from(checklistItems), db().select().from(mcpRequests),
    ])
    const before = await snapshot()
    for (const [name, args] of [['get_rating', { at: AT }], ['get_pulse', { at: AT }], ['get_person_pulse', { person: ids().e1, at: AT }]] as const) {
      const result = await mcp.tool('m1', name, args)
      expect(text(result)).toContain(JSON.stringify(success(result)))
    }
    expect(await snapshot()).toEqual(before)
  })
})
