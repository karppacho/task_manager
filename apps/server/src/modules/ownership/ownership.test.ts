import { randomBytes, randomUUID } from 'node:crypto'
import fastifyCookie from '@fastify/cookie'
import { ADMIN_RIGHT_KEYS, buildOrg, type OwnershipPreviewDto } from '@task-manager/shared/model'
import { and, eq, inArray } from 'drizzle-orm'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptSecret, generateRecoveryCodes, generateTotpSecret, hashToken, totpCode } from '../../auth'
import { loadConfig } from '../../config'
import { adminJournal, divisions, loginAttempts, offices, recoveryCodes, sessions, unitDivisions, units, userDivisions, users } from '../../db/schema'
import { installErrorHandler } from '../../http/errors'
import { installSessionAuth, type RequestActor } from '../../http/session'
import { createCompany, type Company } from '../../test/company'
import { observed, waitForLockWaiters } from '../../test/races'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { loadActors } from '../rights/actor'
import { structureSource } from '../structure/preview'
import { ownershipRoutes } from './routes'
import { OwnershipService } from './service'

const key = randomBytes(32)
const path = '/api/admin/ownership'

describe.skipIf(!TEST_DATABASE_URL)('atomic ownership transfer on private Postgres5433', { timeout: 60_000 }, () => {
  let testDb: TestDb, app: FastifyInstance, company: Company, service: OwnershipService
  let secret: string, codes: string[]
  const db = () => testDb.db
  const id = (who: keyof Company['ids']) => company.ids[who]
  const row = async (who: keyof Company['ids']) => (await db().select().from(users).where(eq(users.id, id(who))))[0]!
  const journal = () => db().select().from(adminJournal).where(and(eq(adminJournal.action, 'ownership_transferred'), inArray(adminJournal.actorId, Object.values(company.ids))))
  const preview = (who: keyof Company['ids'] = 'o', target: keyof Company['ids'] = 'e1') => company.call(who, 'POST', `${path}/preview`, { targetUserId: id(target) })
  const confirm = (proof: OwnershipPreviewDto, who: keyof Company['ids'] = 'o', factor: object = { recoveryCode: codes.shift()! }) => company.call(who, 'POST', `${path}/confirm`, { targetUserId: proof.newOwner.id, previewToken: proof.previewToken, ...factor })
  const context = async (who: keyof Company['ids'] = 'o') => {
    const actor = (await loadActors(db(), [id(who)])).get(id(who))!
    const [session] = await db().select({ id: sessions.id }).from(sessions).where(eq(sessions.tokenHash, hashToken(company.tokens[who]!)))
    return { actor: { ...actor, sessionId: session!.id } satisfies RequestActor, ip: null }
  }
  const getPreview = async () => {
    const response = await preview()
    expect(response.statusCode, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    return response.json<OwnershipPreviewDto>()
  }

  beforeAll(async () => {
    testDb = await createTestDb()
    service = new OwnershipService(db(), key)
    app = Fastify()
    installErrorHandler(app)
    app.register(fastifyCookie)
    installSessionAuth(app, db())
    app.register(ownershipRoutes, { prefix: '/api', db: db(), config: loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: key.toString('base64') }), notifier: undefined as never })
    await app.ready()
  }, 60_000)
  afterAll(async () => { await app?.close(); await testDb?.drop() })
  beforeEach(async () => {
    vi.restoreAllMocks()
    await testDb.pool.query('TRUNCATE users, units, offices, divisions, login_attempts CASCADE')
    company = await createCompany(testDb, app)
    secret = generateTotpSecret()
    await db().update(users).set({ totpEnabled: true, totpSecretEnc: encryptSecret(secret, key) }).where(eq(users.id, id('o')))
    const recovery = generateRecoveryCodes(4)
    codes = recovery.codes
    await db().insert(recoveryCodes).values(recovery.hashes.map((codeHash) => ({ userId: id('o'), codeHash })))
  })

  it('requires the actual owner, denying anonymous, admin and all eleven granular rights', async () => {
    await db().update(users).set({ adminRights: Object.fromEntries(ADMIN_RIGHT_KEYS.map((right) => [right, true])) }).where(eq(users.id, id('e2')))
    expect((await app.inject({ method: 'POST', url: `${path}/preview`, payload: { targetUserId: id('e1') } })).statusCode).toBe(401)
    const proof = await getPreview()
    for (const who of ['adm', 'e2'] as const) {
      expect((await preview(who)).statusCode).toBe(403)
      expect((await confirm(proof, who, { recoveryCode: codes[0] })).statusCode).toBe(403)
    }
    expect(await journal()).toEqual([])
    expect((await row('o')).role).toBe('owner')
  })

  it('rejects self, disabled and absent targets without consuming a factor', async () => {
    expect((await preview('o', 'o')).statusCode).toBe(400)
    expect((await preview('o', 'x')).statusCode).toBe(409)
    expect((await company.call('o', 'POST', `${path}/preview`, { targetUserId: randomUUID() })).statusCode).toBe(404)
    expect(await db().select().from(recoveryCodes)).toHaveLength(4)
  })

  it('requires an actual web-session identity and the owner’s currently configured second factor', async () => {
    const ctx = await context()
    await expect(service.preview({ ...ctx, actor: { ...ctx.actor, sessionId: '' } }, { targetUserId: id('e1') })).rejects.toMatchObject({ status: 401 })
    const proof = await getPreview()
    await db().update(users).set({ totpEnabled: false }).where(eq(users.id, id('o')))
    expect((await confirm(proof, 'o', { recoveryCode: codes[0] })).statusCode).toBe(403)
    expect(await journal()).toEqual([])
    expect(await db().select().from(recoveryCodes)).toHaveLength(4)
  })

  it('detaches a deep descendant, retains staffing links and heads, and preserves exactly one owner', async () => {
    const [division] = await db().insert(divisions).values({ name: 'Направление' }).returning()
    const [office] = await db().insert(offices).values({ name: 'Офис' }).returning()
    const unit = await db().transaction(async (tx) => {
      const [created] = await tx.insert(units).values({ name: 'Отдел', headUserId: id('e1'), divisionScope: 'selected' }).returning()
      await tx.insert(unitDivisions).values({ unitId: created!.id, divisionId: division!.id })
      await tx.update(users).set({ unitId: created!.id, officeId: office!.id, divisionScope: 'selected', adminRights: { invite: false, see_all_tasks: true } }).where(eq(users.id, id('e1')))
      await tx.insert(userDivisions).values({ userId: id('e1'), divisionId: division!.id })
      return created!
    })
    const allBefore = await db().select().from(users)
    const proof = await getPreview()
    expect(proof.canConfirm).toBe(true)
    expect(proof.treeChanges).toEqual(expect.arrayContaining([expect.objectContaining({ userId: id('z'), managerIdBefore: id('o'), managerIdAfter: id('e1') })]))
    const response = await confirm(proof)
    expect(response.statusCode, response.body).toBe(204)
    const allAfter = await db().select().from(users)
    expect(allAfter.filter((person) => person.role === 'owner').map((person) => person.id)).toEqual([id('e1')])
    expect(await row('o')).toMatchObject({ role: 'member', isAdmin: true, managerId: id('e1') })
    expect(await row('e1')).toMatchObject({ role: 'owner', isAdmin: true, managerId: null, adminRights: {}, unitId: unit!.id, officeId: office!.id, divisionScope: 'selected', totpEnabled: false })
    for (const person of allBefore.filter((person) => person.id !== id('o') && person.id !== id('e1'))) expect(allAfter.find((after) => after.id === person.id)).toEqual(person)
    expect((await db().select().from(units))[0]!.headUserId).toBe(id('e1'))
    expect(await db().select().from(userDivisions)).toEqual([{ userId: id('e1'), divisionId: division!.id }])
    const tree = buildOrg(allAfter.map((person) => ({ ...person, disabled: person.disabledAt !== null })))
    expect(tree.managerOf(id('e1'))).toBe(null)
    expect(tree.isBelow(id('o'), id('e1'))).toBe(true)
    expect(tree.isBelow(id('d1'), id('o'))).toBe(true)
    const [entry] = await journal()
    expect(entry).toMatchObject({ actorId: id('o'), targetId: id('e1'), basis: 'собственник', before: { ownerId: id('o') }, after: { ownerId: id('e1') } })
    expect(JSON.stringify(entry)).not.toMatch(/previewToken|sessionId|totp|recovery|password|secret/i)
  })

  it('snapshots a same-level move after an earlier directory read and confirms that exact source', async () => {
    for (const who of ['d1', 'd2'] as const) await db().update(users).set({ managerId: null }).where(eq(users.id, id(who)))
    await db().update(users).set({ managerId: id('d1') }).where(eq(users.id, id('e2')))
    const directory = await db().select().from(users)
    await db().update(users).set({ managerId: id('d2'), firstName: 'Актуальное', jobTitle: 'Актуальная должность' }).where(eq(users.id, id('e2')))
    const proof = await getPreview()
    expect(directory.find(person => person.id === id('e2'))!.managerId).toBe(id('d1'))
    expect(proof.treeChanges.some(person => person.userId === id('e2'))).toBe(false)
    expect(proof.treeSnapshot).toHaveLength(directory.length)
    expect(proof.treeSnapshot!.find(person => person.userId === id('e2'))).toMatchObject({
      name: `Актуальное ${directory.find(person => person.id === id('e2'))!.lastName}`,
      jobTitle: 'Актуальная должность',
      before: { managerId: id('d2'), level: 2 }, after: { managerId: id('d2'), level: 2 },
    })
    expect((await confirm(proof)).statusCode).toBe(204)
    expect((await row('e2')).managerId).toBe(id('d2'))
  })

  it('previews every unit/head conflict including descendants and refuses without altering assignments', async () => {
    await db().update(users).set({ managerId: id('e1') }).where(eq(users.id, id('e2')))
    const [unit] = await db().insert(units).values({ name: 'Ветка главы', headUserId: id('m1') }).returning()
    for (const who of ['e1', 'e2'] as const) await db().update(users).set({ unitId: unit!.id }).where(eq(users.id, id(who)))
    const proof = await getPreview()
    expect(proof.canConfirm).toBe(false)
    expect(proof.conflicts).toEqual([{ unitId: unit!.id, unitName: unit!.name, headUserId: id('m1'), userIds: expect.arrayContaining([id('e1'), id('e2')]), reason: 'outside_head' }])
    const response = await confirm(proof)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ error: 'unit_head_conflict', details: { reason: 'ownership_structure_conflict', conflicts: proof.conflicts } })
    expect((await row('e1')).managerId).toBe(id('m1'))
    expect((await row('e2')).managerId).toBe(id('e1'))
    expect((await db().select().from(units))[0]!.headUserId).toBe(id('m1'))
    expect(await db().select().from(recoveryCodes)).toHaveLength(4)
    expect(await journal()).toEqual([])
  })

  it('binds confirmation to target, structure, actor session and expiry; preview discloses no credentials', async () => {
    const proof = await getPreview()
    const code = codes[0]!
    const payload = { targetUserId: id('e1'), previewToken: proof.previewToken, recoveryCode: code }
    expect((await company.call('o', 'POST', `${path}/confirm`, { ...payload, targetUserId: id('e2') })).statusCode).toBe(409)
    expect((await company.call('o', 'POST', `${path}/confirm`, { ...payload, previewToken: proof.previewToken + 'tampered' })).statusCode).toBe(409)
    const ctx = await context()
    const [otherSession] = await db().insert(sessions).values({ userId: id('o'), tokenHash: hashToken(randomBytes(32).toString('hex')), expiresAt: new Date(Date.now() + 86_400_000) }).returning()
    await expect(service.confirm({ ...ctx, actor: { ...ctx.actor, sessionId: otherSession!.id } }, payload)).rejects.toMatchObject({ status: 409 })
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000)
    expect((await company.call('o', 'POST', `${path}/confirm`, payload)).statusCode).toBe(409)
    vi.restoreAllMocks()
    await db().update(users).set({ managerId: id('d2') }).where(eq(users.id, id('e2')))
    expect((await company.call('o', 'POST', `${path}/confirm`, payload)).statusCode).toBe(409)
    expect(JSON.stringify(proof)).not.toMatch(/sessionId|password|secret|recovery|totp/i)
    expect(await db().select().from(recoveryCodes)).toHaveLength(4)
  })

  it('keeps TOTP replay protection and denies replay/stale-owner requests after transfer', async () => {
    const now = Math.floor(Date.now() / 30_000) * 30_000 + 5000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const code = totpCode(secret, now)
    const proof = await getPreview()
    const ctx = await context()
    await db().update(users).set({ totpLastStep: Math.floor(now / 30_000) }).where(eq(users.id, id('o')))
    expect((await confirm(proof, 'o', { code })).statusCode).toBe(400)
    await db().update(users).set({ totpLastStep: null }).where(eq(users.id, id('o')))
    expect((await confirm(proof, 'o', { code })).statusCode).toBe(204)
    await expect(service.confirm(ctx, { targetUserId: id('e1'), previewToken: proof.previewToken, code })).rejects.toMatchObject({ status: 403 })
    expect((await confirm(proof, 'o', { code })).statusCode).toBe(403)
    expect(await journal()).toHaveLength(1)
  })

  it('does not reuse a consumed recovery code, persists failed attempts, and respects existing login throttle', async () => {
    const proof = await getPreview()
    const code = codes[0]!
    // Consume through the same verifier used by login and ownership.
    const { verifySecondFactor } = await import('../auth/service')
    expect(await verifySecondFactor(db(), await row('o'), secret, { recoveryCode: code }, Date.now())).toBe(true)
    expect((await confirm(proof, 'o', { recoveryCode: code })).statusCode).toBe(400)
    expect(await db().select().from(loginAttempts)).toHaveLength(1)
    const { recordLoginAttempt } = await import('../auth/service')
    for (let i = 0; i < 30; i++) await recordLoginAttempt(db(), 'o', '127.0.0.1', false, Date.now())
    const response = await confirm(proof, 'o', { recoveryCode: codes[1] })
    expect(response.statusCode).toBe(429)
    expect(await journal()).toEqual([])
    expect((await row('o')).role).toBe('owner')
  })

  it.each(['promotion', 'journal'])('rolls back roles, manager links and the second factor on injected %s failure', async (stage) => {
    const proof = await getPreview()
    const code = codes[0]!
    const before = await db().select().from(users)
    await testDb.pool.query(`CREATE FUNCTION fail_ownership() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic ownership failure' USING ERRCODE='23514'; END $$`)
    const table = stage === 'promotion' ? 'users' : 'admin_journal'
    await testDb.pool.query(stage === 'promotion'
      ? `CREATE TRIGGER ownership_failure BEFORE UPDATE ON users FOR EACH ROW WHEN (NEW.role = 'owner') EXECUTE FUNCTION fail_ownership()`
      : `CREATE TRIGGER ownership_failure BEFORE INSERT ON admin_journal FOR EACH ROW EXECUTE FUNCTION fail_ownership()`)
    try {
      expect((await confirm(proof, 'o', { recoveryCode: code })).statusCode).toBe(500)
      expect(await db().select().from(users)).toEqual(before)
      expect(await db().select().from(recoveryCodes)).toHaveLength(4)
      expect(await journal()).toEqual([])
    } finally {
      await testDb.pool.query(`DROP TRIGGER ownership_failure ON ${table}`)
      await testDb.pool.query('DROP FUNCTION fail_ownership()')
    }
    expect((await confirm(proof, 'o', { recoveryCode: code })).statusCode).toBe(204)
  })

  it('serializes concurrent confirmations to exactly one transfer', async () => {
    const ctx = await context()
    const proof = await service.preview(ctx, { targetUserId: id('e1') })
    const results = await Promise.allSettled([codes[0]!, codes[1]!].map((recoveryCode) => service.confirm(ctx, { targetUserId: id('e1'), previewToken: proof.previewToken, recoveryCode })))
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 403 } })
    expect(await journal()).toHaveLength(1)
    expect(await db().select().from(recoveryCodes)).toHaveLength(3)
  })

  it('never revives a consumed approval after A→B→A restores the same structure', async () => {
    await db().update(users).set({ managerId: id('o'), isAdmin: true, totpEnabled: true, totpSecretEnc: encryptSecret(generateTotpSecret(), key) }).where(eq(users.id, id('e1')))
    const backup = generateRecoveryCodes(1)
    await db().insert(recoveryCodes).values({ userId: id('e1'), codeHash: backup.hashes[0]! })
    const originalStructure = (await structureSource(db())).source
    const originalProof = await getPreview()
    expect((await confirm(originalProof)).statusCode).toBe(204)
    const back = await preview('e1', 'o')
    expect(back.statusCode, back.body).toBe(200)
    expect((await confirm(back.json<OwnershipPreviewDto>(), 'e1', { recoveryCode: backup.codes[0] })).statusCode).toBe(204)
    expect((await structureSource(db())).source).toBe(originalStructure)
    expect((await confirm(originalProof, 'o', { recoveryCode: codes[0] })).statusCode).toBe(409)
    expect(await journal()).toHaveLength(2)
  })

  it.each(['session', 'structure', 'disabled_target'])('rechecks %s after waiting for the organization lock', async (change) => {
    const ctx = await context()
    const proof = await service.preview(ctx, { targetUserId: id('e1') })
    const client = await testDb.pool.connect()
    let pending: Promise<void> | undefined
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(2026110601)')
      pending = observed(service.confirm(ctx, { targetUserId: id('e1'), previewToken: proof.previewToken, recoveryCode: codes[0] }))
      await waitForLockWaiters(testDb, 1)
      if (change === 'session') await client.query('DELETE FROM sessions WHERE id=$1', [ctx.actor.sessionId])
      if (change === 'structure') await client.query('UPDATE users SET manager_id=$1 WHERE id=$2', [id('d2'), id('e2')])
      if (change === 'disabled_target') await client.query('UPDATE users SET disabled_at=now() WHERE id=$1', [id('e1')])
      await client.query('COMMIT')
      await expect(pending).rejects.toMatchObject({ status: change === 'session' ? 401 : 409 })
    } finally {
      await client.query('ROLLBACK')
      client.release()
      await pending?.catch(() => {})
    }
    expect((await row('o')).role).toBe('owner')
    expect(await db().select().from(recoveryCodes)).toHaveLength(4)
    expect(await journal()).toEqual([])
  })
})
