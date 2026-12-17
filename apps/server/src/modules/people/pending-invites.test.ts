import { randomBytes } from 'node:crypto'
import type { PendingInviteDto } from '@task-manager/shared/model'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { totpCode } from '../../auth'
import { loadConfig } from '../../config'
import { adminJournal, invites, recoveryCodes, sessions, userOnboarding, users } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createUserWithInvite } from '../auth/service'

const PUBLIC_URL = 'http://localhost:5173'
const PASSWORD = 'correct horse battery'

describe.skipIf(!TEST_DATABASE_URL)('pending invitations registry and exact-link revocation', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let serial = 0

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL, HELP_TOURS: 'true', TOTP_ENCRYPTION_KEY: randomBytes(32).toString('base64') }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  const call = (who: Parameters<Company['call']>[0], method: Parameters<Company['call']>[1], url: string) => company.call(who, method, url)
  const list = (who: Parameters<Company['call']>[0] = 'o') => call(who, 'GET', '/api/invites')
  const revoke = (id: string, who: Parameters<Company['call']>[0] = 'o') => call(who, 'DELETE', `/api/invites/${id}`)
  const entries = (userId: string) => testDb.db.select().from(adminJournal).where(and(eq(adminJournal.targetId, userId), eq(adminJournal.action, 'invite_revoked')))
  const rowOf = async (userId: string) => (await testDb.db.select().from(users).where(eq(users.id, userId)))[0]!
  const tokenOf = (url: string) => url.split('/invite/')[1]!
  const info = (token: string) => app.inject({ method: 'GET', url: `/api/invites/${token}` })
  const accept = (token: string, secret: string) => app.inject({
    method: 'POST', url: `/api/invites/${token}/accept`,
    payload: { password: PASSWORD, code: totpCode(secret, Date.now()), jobTitle: 'Сотрудник' },
  })

  async function pending(extra: { isAdmin?: boolean } = {}) {
    const created = await createUserWithInvite(testDb.db, {
      login: `pending.${++serial}`, firstName: 'Новый', lastName: 'Сотрудник', managerId: company.ids.m2, ...extra,
    }, { createdBy: company.ids.o, publicUrl: PUBLIC_URL })
    const [invite] = await testDb.db.select({ id: invites.id }).from(invites).where(eq(invites.userId, created.user.id))
    return { userId: created.user.id, id: invite!.id, token: tokenOf(created.inviteUrl) }
  }

  it('returns only the explicit private payload and manual link handoff, without a delivery claim or secrets', async () => {
    const p = await pending()
    const response = await list()
    expect(response.statusCode, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const item = response.json<PendingInviteDto[]>().find((i) => i.id === p.id)!
    expect(Object.keys(item).sort()).toEqual(['id', 'userId', 'login', 'firstName', 'lastName', 'createdAt', 'expiresAt', 'createdBy', 'linkDelivery'].sort())
    expect(item).toMatchObject({ userId: p.userId, createdBy: company.ids.o, linkDelivery: 'manual' })
    expect(response.body).not.toContain(p.token)
    expect(response.body).not.toMatch(/tokenHash|passwordHash|totpSecret|inviteUrl|emailSent|deliveredAt/)
    expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.parse(item.createdAt))
  })

  it('enforces direct API access and target strength without turning granular invite permission into admin', async () => {
    const weak = await pending()
    const admin = await pending({ isAdmin: true })
    const stronger = await pending()
    await grantPerson(testDb.db, stronger.userId, { see_all_tasks: true })
    expect((await app.inject({ method: 'GET', url: '/api/invites' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `/api/invites/${weak.id}` })).statusCode).toBe(401)
    expect((await list('e1')).statusCode).toBe(403)
    expect((await revoke(weak.id, 'e1')).statusCode).toBe(403)
    await grantPerson(testDb.db, company.ids.e1, { invite: true })
    try {
      const response = await list('e1')
      expect(response.statusCode, response.body).toBe(200)
      const ids = response.json<PendingInviteDto[]>().map((i) => i.id)
      expect(ids).toContain(weak.id)
      expect(ids).not.toContain(admin.id)
      expect(ids).not.toContain(stronger.id)
      expect((await revoke(admin.id, 'e1')).statusCode).toBe(403)
      expect((await revoke(stronger.id, 'e1')).statusCode).toBe(403)
      expect((await revoke(weak.id, 'e1')).statusCode).toBe(204)
      expect((await entries(weak.userId))[0]!.basis).toBe('право 1')
      expect(await entries(admin.userId)).toHaveLength(0)
    } finally { await grantPerson(testDb.db, company.ids.e1, {}) }
  })

  it.each(['expired', 'used', 'password', 'blocked', 'passwordSet', 'registered'] as const)('excludes and refuses %s links', async (state) => {
    const p = await pending()
    if (state === 'expired') await testDb.db.update(invites).set({ expiresAt: new Date(0) }).where(eq(invites.id, p.id))
    if (state === 'used') await testDb.db.update(invites).set({ usedAt: new Date() }).where(eq(invites.id, p.id))
    if (state === 'password') await testDb.db.update(invites).set({ kind: 'password' }).where(eq(invites.id, p.id))
    if (state === 'blocked') await testDb.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, p.userId))
    if (state === 'passwordSet') await testDb.db.update(users).set({ passwordHash: 'already set' }).where(eq(users.id, p.userId))
    if (state === 'registered') {
      expect((await info(p.token)).statusCode).toBe(200)
      await testDb.db.update(users).set({ totpEnabled: true }).where(eq(users.id, p.userId))
    }
    expect((await list()).json<PendingInviteDto[]>().map((i) => i.id)).not.toContain(p.id)
    expect((await revoke(p.id)).statusCode).toBe(410)
    expect(await entries(p.userId)).toHaveLength(0)
    expect(await testDb.db.select().from(invites).where(eq(invites.id, p.id))).toHaveLength(1)
  })

  it('keeps a real reset invitation visible only to administrators despite its past login timestamp', async () => {
    await testDb.db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, company.ids.e3))
    const issued = await call('adm', 'POST', `/api/users/${company.ids.e3}/invite`)
    expect(issued.statusCode, issued.body).toBe(200)
    const [invite] = await testDb.db.select({ id: invites.id }).from(invites).where(eq(invites.userId, company.ids.e3))
    expect((await list('adm')).json<PendingInviteDto[]>().map((i) => i.id)).toContain(invite!.id)
    await grantPerson(testDb.db, company.ids.e1, { invite: true })
    try {
      expect((await list('e1')).json<PendingInviteDto[]>().map((i) => i.id)).not.toContain(invite!.id)
      expect((await revoke(invite!.id, 'e1')).statusCode).toBe(403)
    } finally { await grantPerson(testDb.db, company.ids.e1, {}) }
    expect((await revoke(invite!.id, 'adm')).statusCode).toBe(204)
    expect((await entries(company.ids.e3))[0]!.basis).toBe('администратор')
  })

  it('revokes once, gives 410 on link use and replay, leaves the employee and records no secrets', async () => {
    const p = await pending()
    const opened = await info(p.token)
    expect(opened.statusCode, opened.body).toBe(200)
    const before = await rowOf(p.userId)
    expect((await revoke(p.id)).statusCode).toBe(204)
    expect((await revoke(p.id)).statusCode).toBe(410)
    expect((await revoke('not-an-id')).statusCode).toBe(410)
    expect((await info(p.token)).statusCode).toBe(410)
    expect((await accept(p.token, opened.json().totpSecret)).statusCode).toBe(410)
    expect(await rowOf(p.userId)).toEqual(before)
    const written = await entries(p.userId)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ before: { inviteId: p.id, status: 'pending' }, after: { inviteId: p.id, status: 'revoked' } })
    expect(JSON.stringify(written)).not.toContain(p.token)
    expect(JSON.stringify(written)).not.toMatch(/tokenHash|inviteUrl|totpSecret/)
  })

  it('reuses existing reissue: a stale id cannot revoke the replacement, which can still be accepted', async () => {
    const p = await pending()
    const reissued = await call('o', 'POST', `/api/users/${p.userId}/invite`)
    expect(reissued.statusCode, reissued.body).toBe(200)
    expect((await info(p.token)).statusCode).toBe(410)
    expect((await revoke(p.id)).statusCode).toBe(410)
    const token = tokenOf(reissued.json().inviteUrl)
    const opened = await info(token)
    expect(opened.statusCode, opened.body).toBe(200)
    expect((await accept(token, opened.json().totpSecret)).statusCode).toBe(200)
    const [used] = await testDb.db.select().from(invites).where(eq(invites.userId, p.userId))
    expect((await revoke(used!.id)).statusCode).toBe(410)
    expect((await info(token)).statusCode).toBe(410)
    expect(await entries(p.userId)).toHaveLength(0)
  })

  it('rolls the deletion back when the journal write fails', async () => {
    const p = await pending()
    await testDb.db.execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT refuses_invite_revoke CHECK (action <> 'invite_revoked') NOT VALID`)
    try { expect((await revoke(p.id)).statusCode).toBe(500) }
    finally { await testDb.db.execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT refuses_invite_revoke`) }
    expect((await info(p.token)).statusCode).toBe(200)
    expect(await entries(p.userId)).toHaveLength(0)
  })

  it.each(['revoke', 'accept'] as const)('%s winning the user lock preserves a single valid outcome and onboarding', async (winner) => {
    const p = await pending()
    const opened = await info(p.token)
    expect(opened.statusCode, opened.body).toBe(200)
    const gate = await holdLock(testDb, 'select id from invites where id = $1 for update', [p.id])
    const started: Promise<unknown>[] = []
    try {
      const first = observed(winner === 'revoke' ? revoke(p.id) : accept(p.token, opened.json().totpSecret))
      started.push(first)
      await waitForLockWaiters(testDb, 1)
      const second = observed(winner === 'revoke' ? accept(p.token, opened.json().totpSecret) : revoke(p.id))
      started.push(second)
      await waitForLockWaiters(testDb, 2)
      await gate.release()
      const [a, b] = await Promise.all([first, second])
      expect([a.statusCode, b.statusCode]).toEqual(winner === 'revoke' ? [204, 410] : [200, 410])
      const row = await rowOf(p.userId)
      expect(row.totpEnabled).toBe(winner === 'accept')
      expect(row.passwordHash === null).toBe(winner === 'revoke')
      expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, p.userId))).toHaveLength(winner === 'accept' ? 1 : 0)
      expect(await testDb.db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, p.userId))).toHaveLength(winner === 'accept' ? 10 : 0)
      expect(await testDb.db.select().from(userOnboarding).where(eq(userOnboarding.userId, p.userId))).toHaveLength(winner === 'accept' ? 1 : 0)
      expect(await entries(p.userId)).toHaveLength(winner === 'revoke' ? 1 : 0)
    } finally { await gate.release(); await Promise.allSettled(started) }
  })

  it.each(['revoke', 'reissue'] as const)('%s winning against the other never deletes the replacement', async (winner) => {
    const p = await pending()
    const gate = await holdLock(testDb, 'select id from invites where id = $1 for update', [p.id])
    const reissue = () => call('o', 'POST', `/api/users/${p.userId}/invite`)
    const started: Promise<unknown>[] = []
    try {
      const first = observed(winner === 'revoke' ? revoke(p.id) : reissue())
      started.push(first)
      await waitForLockWaiters(testDb, 1)
      const second = observed(winner === 'revoke' ? reissue() : revoke(p.id))
      started.push(second)
      await waitForLockWaiters(testDb, 2)
      await gate.release()
      const [a, b] = await Promise.all([first, second])
      expect([a.statusCode, b.statusCode]).toEqual(winner === 'revoke' ? [204, 200] : [200, 410])
      const issued = winner === 'reissue' ? a : b
      expect((await info(tokenOf(issued.json().inviteUrl))).statusCode).toBe(200)
      expect(await testDb.db.select().from(invites).where(eq(invites.userId, p.userId))).toHaveLength(1)
      expect(await entries(p.userId)).toHaveLength(winner === 'revoke' ? 1 : 0)
    } finally { await gate.release(); await Promise.allSettled(started) }
  })

  it.each(['list', 'revoke'] as const)('%s refreshes invite rights after waiting for the structure lock', async (operation) => {
    const p = await pending()
    await grantPerson(testDb.db, company.ids.e1, { invite: true })
    const gate = await holdLock(testDb, 'select pg_advisory_xact_lock($1)', [2026110601])
    let request: Promise<unknown> | undefined
    try {
      const running = observed(operation === 'list' ? list('e1') : revoke(p.id, 'e1'))
      request = running
      await waitForLockWaiters(testDb, 1)
      await grantPerson(testDb.db, company.ids.e1, {})
      await gate.release()
      expect((await running).statusCode).toBe(403)
      expect((await info(p.token)).statusCode).toBe(200)
      expect(await entries(p.userId)).toHaveLength(0)
    } finally { await gate.release(); if (request) await Promise.allSettled([request]); await grantPerson(testDb.db, company.ids.e1, {}) }
  })
})
