import { randomBytes } from 'node:crypto'
import { ADMIN_RIGHT_KEYS, type AdminRight, type AdminUsersDto, type EmployeeCardDto } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { recoveryCodes, recoveryEmails, sessions, users } from '../../db/schema'
import { createCompany, type Company, type Person } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { grantPerson, grantUnit, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createUserWithInvite } from '../auth/service'
import { loadDirectory } from '../org/org'
import { peopleSignInState as mcpSignInState } from '../../mcp/tools/admin-access'
import { peopleSignInState } from './registry'

const ADMIN_SECTION_RIGHTS: readonly AdminRight[] = ['block', 'manage_units', 'manage_groups', 'grant_rights']
const PUBLIC_URL = 'http://localhost:5173'

describe.skipIf(!TEST_DATABASE_URL)('administrative employee registry', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let pause: { entered: () => void; wait: Promise<void> } | undefined

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL, TOTP_ENCRYPTION_KEY: randomBytes(32).toString('base64') }), { db: testDb.db })
    app.addHook('preHandler', async (request) => {
      if (pause && request.url === '/api/admin/users' && request.headers['x-registry-gate'] === 'yes') {
        pause.entered()
        await pause.wait
      }
    })
    await app.ready()
  }, 60_000)
  beforeEach(async () => {
    await testDb.db.execute(sql`TRUNCATE users CASCADE`)
    company = await createCompany(testDb, app)
    pause = undefined
  })
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  const list = (who: Person = 'o') => company.call(who, 'GET', '/api/admin/users')
  const find = (response: LightMyRequestResponse, id: string) => response.json<AdminUsersDto>().users.find(item => item.user.id === id)!

  it.each(['o', 'adm'] as const)('allows %s and returns the same ordered public directory with disabled people', async (who) => {
    const response = await list(who)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const directory = await loadDirectory(testDb.db)
    expect(response.json<AdminUsersDto>().users.map(item => item.user)).toEqual(directory.users)
    expect(find(response, company.ids.x).user.disabled).toBe(true)
    expect(find(response, company.ids.adm).user).toMatchObject({ role: 'member', jobTitle: 'Роль adm', isAdmin: true })
  })

  it('denies anonymous, ordinary members and managers without administrative-section rights', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/users' })).statusCode).toBe(401)
    for (const who of ['e1', 'm1', 'd1', 'x'] as const) {
      expect((await list(who)).statusCode, who).toBe(who === 'x' ? 401 : 403)
    }
  })

  it.each(ADMIN_RIGHT_KEYS)('uses existing canSeeAdminSection for delegated %s', async (right) => {
    await grantPerson(testDb.db, company.ids.e1, { [right]: true })
    const response = await list('e1')
    expect(response.statusCode, response.body).toBe(ADMIN_SECTION_RIGHTS.includes(right) ? 200 : 403)
  })

  it('uses inherited administrative rights and respects an explicit personal refusal', async () => {
    const unitId = await makeUnit(testDb.db, 'Registry rights')
    await grantUnit(testDb.db, unitId, ['manage_units'])
    await place(testDb.db, company.ids.e1, { unitId })
    expect((await list('e1')).statusCode).toBe(200)
    await grantPerson(testDb.db, company.ids.e1, { manage_units: false })
    expect((await list('e1')).statusCode).toBe(403)
  })

  it('matches employee-card readiness for complete, partial, reset, invited and disabled accounts without leaking credentials', async () => {
    const lastLoginAt = new Date('2026-11-10T15:00:00Z')
    await testDb.db.update(users).set({ passwordHash: 'private-password', totpEnabled: true, totpSecretEnc: 'private-totp',
      lastLoginAt, adminRights: { see_pulse: true }, email: 'public-contact@example.com' }).where(eq(users.id, company.ids.e1))
    await testDb.db.update(users).set({ passwordHash: null, totpEnabled: true, totpSecretEnc: 'private-e2-totp' }).where(eq(users.id, company.ids.e2))
    await testDb.db.update(users).set({ totpEnabled: true, totpSecretEnc: 'private-e3-totp', lastLoginAt }).where(eq(users.id, company.ids.e3))
    await testDb.db.update(users).set({ totpEnabled: true, totpSecretEnc: 'private-disabled-totp' }).where(eq(users.id, company.ids.x))
    await testDb.db.insert(recoveryEmails).values({ userId: company.ids.e1, email: 'private-recovery@example.com', verifiedAt: new Date() })
    await testDb.db.insert(recoveryCodes).values({ userId: company.ids.e1, codeHash: 'private-recovery-proof' })
    const pending = await createUserWithInvite(testDb.db, {
      login: 'registry.pending', firstName: 'Новый', lastName: 'Сотрудник', managerId: company.ids.m2,
    }, { createdBy: company.ids.o, publicUrl: PUBLIC_URL })
    const reset = await company.call('adm', 'POST', `/api/users/${company.ids.e3}/invite`)
    expect(reset.statusCode, reset.body).toBe(200)
    const response = await list()
    expect(response.statusCode, response.body).toBe(200)
    const readiness = new Map([
      [company.ids.e1, true], [company.ids.e2, false], [company.ids.e3, false], [company.ids.m1, false],
      [company.ids.x, true], [pending.user.id, false],
    ])
    for (const [id, signInSet] of readiness) {
      const item = find(response, id)
      const card = await company.call('o', 'GET', `/api/users/${id}`)
      expect(card.statusCode, card.body).toBe(200)
      expect(Object.keys(item).sort()).toEqual(['signInSet', 'user'])
      expect(item).toEqual({ user: card.json<EmployeeCardDto>().user, signInSet })
      expect(item.signInSet).toBe(card.json<EmployeeCardDto>().signInSet)
      expect(item.user).not.toHaveProperty('rights')
    }
    expect(find(response, company.ids.e3).user.lastLoginAt).toBe(lastLoginAt.toISOString())
    expect(find(response, company.ids.e1).user.email).toBe('public-contact@example.com')
    expect(response.body).not.toMatch(/passwordHash|totpSecret|adminRights|recoveryEmail|recoveryCodes|tokenHash|inviteUrl|proof/)
    for (const secret of ['private-password', 'private-totp', 'private-recovery@example.com', 'private-recovery-proof', pending.inviteUrl, reset.json().inviteUrl]) {
      expect(response.body).not.toContain(secret)
    }
    expect(mcpSignInState).toBe(peopleSignInState)
    expect(await mcpSignInState(testDb.db)).toEqual(await peopleSignInState(testDb.db))
  })

  it('rejects an expired browser session', async () => {
    await testDb.db.update(sessions).set({ expiresAt: new Date(0) }).where(eq(sessions.id, company.sessionIds.adm!))
    expect((await list('adm')).statusCode).toBe(401)
  })

  it.each(['rights', 'admin'] as const)('rechecks %s revoked while the request waited for the structure lock', async (kind) => {
    const who = kind === 'admin' ? 'adm' : 'e1'
    if (kind === 'rights') await grantPerson(testDb.db, company.ids.e1, { block: true })
    const gate = await holdLock(testDb, 'select pg_advisory_xact_lock($1)', [2026110601])
    let running: Promise<LightMyRequestResponse> | undefined
    try {
      running = observed(list(who))
      await waitForLockWaiters(testDb, 1)
      if (kind === 'rights') await grantPerson(testDb.db, company.ids.e1, {})
      else await testDb.db.update(users).set({ isAdmin: false }).where(eq(users.id, company.ids.adm))
      await gate.release()
      expect((await running).statusCode).toBe(403)
    } finally {
      await gate.release()
      if (running) await Promise.allSettled([running])
    }
  })

  it('rejects the captured actor when a browser-session reset committed after HTTP authentication', async () => {
    let release!: () => void
    const ready = new Promise<void>((entered) => {
      pause = { entered, wait: new Promise<void>((resolve) => { release = resolve }) }
    })
    const reading = observed(app.inject({ method: 'GET', url: '/api/admin/users', cookies: { tm_session: company.tokens.adm! },
      headers: { 'x-registry-gate': 'yes' } }))
    try {
      await ready
      const reset = await company.call('o', 'POST', `/api/users/${company.ids.adm}/revoke-sessions`)
      expect(reset.statusCode, reset.body).toBe(204)
    } finally {
      release()
      pause = undefined
    }
    const response = await reading
    expect(response.statusCode, response.body).toBe(401)
    expect(response.json()).not.toHaveProperty('users')
  })
})
