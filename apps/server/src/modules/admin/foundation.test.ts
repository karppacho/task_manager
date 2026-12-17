import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { seedReferenceData } from '../../db/reference-data'
import { adminJournal, offices, units, users } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { makeOffice, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { basisOf, record } from './journal'
import { ADMIN_ROUTES } from './routes'

/** The Postgres error code behind a drizzle error. */
const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } }
  return e.code ?? e.cause?.code
}
const failure = async (run: () => Promise<unknown>) => run().then(() => null, (error: unknown) => pgCode(error))

describe.skipIf(!TEST_DATABASE_URL)('the foundation of «Администрирование» (wave C)', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  it('mounts every route of the contract behind the session', async () => {
    for (const route of ADMIN_ROUTES) {
      const url = route.url.replace(':id', '00000000-0000-4000-8000-000000000000')
      const response = await app.inject({ method: route.method, url })
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(401)
    }
  })

  it('writes the journal with its change, drops secrets, and never changes, deletes or wipes an entry', async () => {
    const entry = {
      actor: { id: company.ids.adm, name: 'Адм Тестов' },
      action: 'unit_created' as const,
      target: { kind: 'unit' as const, id: null, name: 'Кадры' },
      after: { name: 'Кадры', passwordHash: 'x', token: 'y' },
      basis: basisOf('manage_units'),
    }
    await testDb.db.transaction((tx) => record(tx, entry))
    await expect(
      testDb.db.transaction(async (tx) => {
        await record(tx, entry)
        throw new Error('rolled back')
      }),
    ).rejects.toThrow('rolled back')
    const rows = await testDb.db.select().from(adminJournal)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'unit_created', basis: 'право 6', actorName: 'Адм Тестов', after: { name: 'Кадры' } })
    expect(basisOf('tree')).toBe('по структуре')
    expect(basisOf('owner')).toBe('собственник')
    expect(await failure(() => testDb.db.execute(sql`UPDATE admin_journal SET basis = 'x'`))).toBe('42501')
    expect(await failure(() => testDb.db.execute(sql`DELETE FROM admin_journal`))).toBe('42501')
    expect(await failure(() => testDb.db.execute(sql`TRUNCATE admin_journal`))).toBe('42501')
    expect(await testDb.db.select().from(adminJournal)).toHaveLength(1)
  })

  it('lets a department or an office go with people in it, who are left without it', async () => {
    const unitId = await makeUnit(testDb.db, 'Склад')
    const officeId = await makeOffice(testDb.db, 'Офис Б')
    await place(testDb.db, company.ids.e2, { unitId, officeId })
    await testDb.db.delete(units).where(eq(units.id, unitId))
    await testDb.db.delete(offices).where(eq(offices.id, officeId))
    const [row] = await testDb.db.select({ unitId: users.unitId, officeId: users.officeId }).from(users).where(eq(users.id, company.ids.e2))
    expect(row).toEqual({ unitId: null, officeId: null })
  })

  it('keeps names unique without regard to case and spaces, and never blank', async () => {
    await makeOffice(testDb.db, 'Офис 1')
    expect(await failure(() => makeOffice(testDb.db, ' офис 1 '))).toBe('23505')
    expect(await failure(() => makeOffice(testDb.db, '   '))).toBe('23514')
    await makeUnit(testDb.db, 'Дизайн-2')
    expect(await failure(() => makeUnit(testDb.db, 'ДИЗАЙН-2'))).toBe('23505')
  })

  it('keeps no checkboxes for an administrator: the switch is all rights', async () => {
    const setRights = () => testDb.db.update(users).set({ adminRights: { invite: true } }).where(eq(users.id, company.ids.adm))
    expect(await failure(setRights)).toBe('23514')
    expect(await failure(() => testDb.db.update(users).set({ adminRights: sql`'[]'::jsonb` }).where(eq(users.id, company.ids.e1)))).toBe('23514')
  })

  it('seeds the starter departments only into an empty database: a deleted one does not come back', async () => {
    const [starter] = await testDb.db.select({ id: units.id, name: units.name }).from(units).limit(1)
    await testDb.db.delete(units).where(eq(units.id, starter!.id))
    expect((await seedReferenceData(testDb.db)).units).toBe(0)
    expect(await testDb.db.select().from(units).where(eq(units.name, starter!.name))).toHaveLength(0)
  })
})
