import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq, like, sql } from 'drizzle-orm'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../test/test-db'
import { divisionOffices, divisions, offices, tasks, units, users } from './schema'
import { seed, unseed } from './demo'

describe.skipIf(!TEST_DATABASE_URL)('demo lifecycle respects shared structure', { timeout: 60000 }, () => {
  let testDb: TestDb
  let ownerId: string
  beforeEach(async () => {
    testDb = await createTestDb()
    const [owner] = await testDb.db.insert(users).values({ login: 'owner-demo-test', firstName: 'Собственник', lastName: 'Тестов', role: 'owner', isAdmin: true }).returning({ id: users.id })
    ownerId = owner!.id
  })
  afterEach(async () => { await testDb?.drop() })

  async function counts() {
    const result: Record<string, number> = {}
    for (const [name, table] of Object.entries({ users, tasks, offices, divisions })) {
      const [row] = await testDb.db.select({ count: sql<number>`count(*)::int` }).from(table)
      result[name] = row!.count
    }
    return result
  }

  it('keeps an unoccupied shared office and clears references to demo heads', async () => {
    await seed(testDb.db)
    const [office] = await testDb.db.select().from(offices).where(eq(offices.name, 'Офис А'))
    const [brand] = await testDb.db.insert(divisions).values({ name: 'Настоящее направление' }).returning()
    await testDb.db.insert(divisionOffices).values({ divisionId: brand!.id, officeId: office!.id })
    const [head] = await testDb.db.select().from(users).where(eq(users.login, 'demo.member04'))
    await testDb.db.update(units).set({ headUserId: head!.id }).where(eq(units.name, 'Маркетинг'))
    await unseed(testDb.db)
    expect(await testDb.db.select().from(users).where(like(users.login, 'demo.%'))).toEqual([])
    expect(await testDb.db.select().from(offices).where(eq(offices.id, office!.id))).toHaveLength(1)
    expect(await testDb.db.select().from(divisionOffices).where(eq(divisionOffices.divisionId, brand!.id))).toMatchObject([{ officeId: office!.id }])
    expect((await testDb.db.select().from(units).where(eq(units.name, 'Маркетинг')))[0]!.headUserId).toBeNull()
    expect((await counts()).users).toBe(1)
  })

  it('rolls seed back when existing department heads would make the demo placement invalid', async () => {
    const [head] = await testDb.db.insert(users).values({ login: 'real-head', firstName: 'Глава', lastName: 'Тестов', managerId: ownerId }).returning()
    await testDb.db.update(units).set({ headUserId: head!.id }).where(eq(units.name, 'Маркетинг'))
    const before = await counts()
    await expect(seed(testDb.db)).rejects.toMatchObject({ body: { error: 'unit_head_conflict' } })
    expect(await counts()).toEqual(before)
    expect((await testDb.db.select().from(units).where(eq(units.name, 'Маркетинг')))[0]!.headUserId).toBe(head!.id)
  })

  it('rolls adoption back when removing a demo manager would break a real head branch', async () => {
    await seed(testDb.db)
    const [head] = await testDb.db.insert(users).values({ login: 'adoption-head', firstName: 'Глава', lastName: 'Тестов', managerId: ownerId }).returning()
    const [manager] = await testDb.db.select().from(users).where(eq(users.login, 'demo.member01'))
    await testDb.db.update(users).set({ managerId: head!.id }).where(eq(users.id, manager!.id))
    const [unit] = await testDb.db.insert(units).values({ name: 'Настоящий отдел', headUserId: head!.id }).returning()
    const [adopted] = await testDb.db.insert(users).values({ login: 'real-adopted', firstName: 'Сотрудник', lastName: 'Тестов', managerId: manager!.id, unitId: unit!.id }).returning()
    const before = await counts()
    await expect(unseed(testDb.db)).rejects.toMatchObject({ body: { error: 'unit_head_conflict' } })
    expect(await counts()).toEqual(before)
    expect((await testDb.db.select().from(users).where(and(eq(users.id, adopted!.id), eq(users.managerId, manager!.id))))).toHaveLength(1)
  })
})
