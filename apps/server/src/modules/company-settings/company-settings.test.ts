import { ADMIN_RIGHT_KEYS } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { companySettings, sessions, users } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { readCompanySettings, updateCompanySettings } from './service'

describe.skipIf(!TEST_DATABASE_URL)('company display name on private Postgres5433', () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const path = '/api/company-settings'
  const call = (who: Person, displayName?: string) => company.call(who, displayName === undefined ? 'GET' : 'PATCH', path,
    displayName === undefined ? undefined : { displayName })

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db, emailTransport: null })
    await app.ready()
  }, 60_000)
  beforeEach(async () => {
    await testDb.db.execute(sql`TRUNCATE users CASCADE`)
    await testDb.db.insert(companySettings).values({ id: 1 }).onConflictDoUpdate({ target: companySettings.id,
      set: { displayName: 'Моя компания', updatedBy: null } })
    company = await createCompany(testDb, app)
  })
  afterAll(async () => { await app?.close(); await testDb?.drop() })

  it('requires sign-in, exposes the same default to employees and never exposes audit metadata', async () => {
    expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PATCH', url: path, payload: { displayName: 'Other' } })).statusCode).toBe(401)
    for (const who of ['o', 'adm', 'e1'] as const) {
      const response = await call(who)
      expect(response.statusCode).toBe(200)
      expect(response.json()).toEqual({ displayName: 'Моя компания' })
      expect(response.headers['cache-control']).toBe('no-store')
    }
  })

  it('allows the actual owner and admin, persists globally, and leaves organization records unchanged', async () => {
    const before = await testDb.db.select().from(users).orderBy(users.id)
    expect((await call('o', '  Компания Альфа  ')).json()).toEqual({ displayName: 'Компания Альфа' })
    expect((await call('e1')).json()).toEqual({ displayName: 'Компания Альфа' })
    const [ownerWrite] = await testDb.db.select().from(companySettings)
    expect(ownerWrite!.updatedBy).toBe(company.ids.o)
    expect((await call('adm', 'Компания Бета')).statusCode).toBe(200)
    const [adminWrite] = await testDb.db.select().from(companySettings)
    expect(adminWrite!.updatedBy).toBe(company.ids.adm)
    expect(adminWrite!.displayName).toBe('Компания Бета')
    expect(await testDb.db.select().from(users).orderBy(users.id)).toEqual(before)
  })

  it('denies a member with every individually delegated right and a stale admin claim', async () => {
    await grantPerson(testDb.db, company.ids.e1, Object.fromEntries(ADMIN_RIGHT_KEYS.map(right => [right, true])))
    expect((await call('e1', 'No')).statusCode).toBe(403)
    const captured = { id: company.ids.adm, role: 'owner' as const, isAdmin: true, rights: [], sessionId: company.sessionIds.adm! }
    await testDb.db.update(users).set({ isAdmin: false }).where(eq(users.id, captured.id))
    await expect(updateCompanySettings(testDb.db, captured, { displayName: 'No' })).rejects.toMatchObject({ status: 403 })
    expect((await call('o')).json()).toEqual({ displayName: 'Моя компания' })
  })

  it('rechecks the live web session and validates direct service callers', async () => {
    const actor = { id: company.ids.o, role: 'owner' as const, isAdmin: true, rights: [], sessionId: company.sessionIds.o! }
    await testDb.db.delete(sessions).where(eq(sessions.id, actor.sessionId))
    await expect(readCompanySettings(testDb.db, actor)).rejects.toMatchObject({ status: 401 })
    await expect(updateCompanySettings(testDb.db, actor, { displayName: 'No' })).rejects.toMatchObject({ status: 401 })
    await expect(updateCompanySettings(testDb.db, { id: company.ids.adm, role: 'member', isAdmin: true, rights: [] }, { displayName: '  ' })).rejects.toHaveProperty('issues')
    for (const displayName of ['', '\u200b', '\u2063', '\tName\n', 'Line\nBreak', 'x'.repeat(161)]) {
      expect((await call('adm', displayName)).statusCode).toBe(400)
    }
  })

  it('serializes competing writes and records the final writer without changing the singleton identity', async () => {
    const results = await Promise.all([call('o', 'From owner'), call('adm', 'From admin')])
    expect(results.map(result => result.statusCode)).toEqual([200, 200])
    const rows = await testDb.db.select().from(companySettings)
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.id).toBe(1)
    expect(row.updatedBy).toBe(row.displayName === 'From owner' ? company.ids.o : company.ids.adm)
    expect((await call('e1')).json()).toEqual({ displayName: row.displayName })
  })
})
