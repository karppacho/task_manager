import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { TaskHistoryPage } from '@task-manager/shared/model'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskObservers, tasks } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('currently authorized all-task history (real Postgres)', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const seeded: Record<string, string> = {}
  const history = async (who: Person, query: Record<string, string> = {}) => {
    const response = await company.call(who, 'GET', `/api/tasks/archive?${new URLSearchParams({ scope: 'all', ...query })}`)
    expect(response.statusCode, response.body).toBe(200)
    return response.json() as TaskHistoryPage
  }
  async function seed(name: string, author: Person, responsible: Person, extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = await testDb.db.insert(tasks).values({ title: name, authorId: company.ids[author], responsibleId: company.ids[responsible], dueDate: '2023-06-15', createdAt: new Date('2023-06-01T21:30:00Z'), ...extra }).returning()
    seeded[name] = row!.id
    return row!
  }
  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    await seed('own-old-done', 'm1', 'e1', { status: 'done', completedAt: new Date('2023-07-01T21:30:00Z') })
    await seed('authored-for-other', 'e1', 'e3')
    const parent = await seed('SECRET-parent', 'm2', 'e3')
    const child = await seed('observed-child', 'm2', 'e3', { parentId: parent.id, status: 'done', completedAt: new Date('2023-07-02T12:00:00Z') })
    await seed('SECRET-sibling', 'm2', 'e3', { parentId: parent.id })
    await seed('SECRET-unrelated', 'm2', 'e3')
    await testDb.db.insert(taskObservers).values({ taskId: child.id, userId: company.ids.e1 })
    await seed('before-window', 'm1', 'e1', { createdAt: new Date('2023-05-01T10:00:00Z'), dueDate: '2023-05-31' })
    await seed('reverse-span', 'm1', 'e1', { createdAt: new Date('2023-06-10T21:30:00Z'), dueDate: '2023-06-01' })
    for (const name of ['twin-a', 'twin-b', 'twin-c']) {
      const row = await seed(name, 'm1', 'e1', { dueDate: '2024-01-01' })
      await testDb.db.update(tasks).set({ createdAt: sql`'2023-06-20T10:00:00.123456Z'::timestamptz` }).where(eq(tasks.id, row.id))
    }
  }, 60_000)
  afterAll(async () => { await app?.close(); await testDb?.drop() }, 60_000)

  it('loads old done, authored-for-others and directly observed child without hidden family metadata', async () => {
    const page = await history('e1', { dueFrom: '2023-06-15', dueTo: '2023-06-15' })
    expect(page.matchingIds.sort()).toEqual(['own-old-done', 'authored-for-other', 'observed-child'].map((name) => seeded[name]!).sort())
    expect(page.tasks.map((task) => task.title).sort()).toEqual(['authored-for-other', 'observed-child', 'own-old-done'])
    expect(page).toMatchObject({ complete: true, next: null })
    expect(JSON.stringify(page)).not.toContain('SECRET')
    const hidden = await history('e1', { q: 'SECRET' })
    expect(hidden).toEqual({ tasks: [], matchingIds: [], next: null, complete: true })
    const owner = await history('o', { q: 'SECRET' })
    expect(owner.matchingIds).toHaveLength(3)
  })
  it('uses Moscow completion days and a true roadmap overlap, including reversed spans', async () => {
    const completed = await history('e1', { from: '2023-07-02', to: '2023-07-02', dueFrom: '2023-06-01', dueTo: '2023-06-30' })
    expect(completed.matchingIds.sort()).toEqual([seeded['own-old-done'], seeded['observed-child']].sort())
    const overlap = await history('e1', { windowFrom: '2023-06-10', windowTo: '2023-06-11' })
    expect(overlap.matchingIds).toContain(seeded['reverse-span'])
    expect(overlap.matchingIds).toContain(seeded['own-old-done'])
    expect(overlap.matchingIds).not.toContain(seeded['before-window'])
    const exact = await history('e1', { windowFrom: '2023-06-10', windowTo: '2023-06-10' })
    expect(exact.matchingIds).not.toContain(seeded['reverse-span']) // created on June11 in Moscow; due before creation
  })
  it('paginates equal microsecond creation times without loss or duplicates, with authorized cursors only', async () => {
    const ids: string[] = []
    let before: string | null = null
    do {
      const page = await history('e1', { q: 'twin', limit: '1', ...(before ? { before } : {}) })
      expect(page.matchingIds).toHaveLength(1)
      ids.push(...page.matchingIds)
      expect(page.complete).toBe(page.next === null)
      if (page.next) expect(page.next).toMatch(/\.123456Z\|/)
      before = page.next
    } while (before && ids.length < 5)
    expect(ids.sort()).toEqual(['twin-a', 'twin-b', 'twin-c'].map((name) => seeded[name]!).sort())
    expect(new Set(ids).size).toBe(3)
  })
  it('rechecks access after observer revocation, with no hidden next or family titles', async () => {
    await testDb.db.delete(taskObservers).where(and(eq(taskObservers.taskId, seeded['observed-child']!), eq(taskObservers.userId, company.ids.e1)))
    const page = await history('e1', { q: 'observed-child', limit: '1' })
    expect(page).toEqual({ tasks: [], matchingIds: [], next: null, complete: true })
  })
  it('rejects invalid/mixed bounds and cursors and keeps the legacy response unchanged', async () => {
    for (const query of [
      { dueFrom: '2026-01-01' }, { windowTo: '2026-01-01' }, { dueFrom: '2026-02-30', dueTo: '2026-03-01' },
      { dueFrom: '2026-02-01', dueTo: '2026-01-01' }, { dueFrom: '2026-01-01', dueTo: '2026-01-02', windowFrom: '2026-01-01', windowTo: '2026-01-02' },
      { before: 'not-a-cursor' },
    ]) expect((await company.call('e1', 'GET', `/api/tasks/archive?${new URLSearchParams(Object.entries({ scope: 'all', ...query }).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))}`)).statusCode).toBe(400)
    const legacy = await company.call('e1', 'GET', '/api/tasks/archive')
    expect(legacy.statusCode).toBe(200)
    expect(Object.keys(legacy.json()).sort()).toEqual(['next', 'tasks'])
    expect((await app.inject({ method: 'GET', url: '/api/tasks/archive?scope=all' })).statusCode).toBe(401)
  })
})
