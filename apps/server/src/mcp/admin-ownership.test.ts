import { randomBytes } from 'node:crypto'
import { ADMIN_RIGHT_KEYS, type OwnershipPreviewDto } from '@task-manager/shared/model'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptSecret, generateRecoveryCodes, generateTotpSecret, totpCode } from '../auth'
import { adminJournal, loginAttempts, oauthTokens, recoveryCodes, units, users } from '../db/schema'
import { OwnershipService, type OwnershipContext } from '../modules/ownership/service'
import { TEST_DATABASE_URL } from '../test/test-db'
import { authenticateAccessToken } from './oauth-store'
import { text, useMcp, type ToolResult } from './test-helpers'

const key = randomBytes(32)
const success = (result: ToolResult) => { expect(result.isError, text(result)).toBeUndefined(); return result.structuredContent! }
describe.skipIf(!TEST_DATABASE_URL)('MCP owner transfer uses real access credentials and existing second factor', { timeout: 60_000 }, () => {
  const mcp = useMcp({ TOTP_ENCRYPTION_KEY: key.toString('base64') })
  const db = () => mcp.testDb.db
  const id = (who: keyof typeof mcp.company.ids) => mcp.company.ids[who]
  let secret: string, codes: string[]
  beforeEach(async () => {
    vi.restoreAllMocks()
    // Fixture restoration is private to this database; actual transfers remain journalled and append-only.
    await db().update(users).set({ role: 'member' }).where(eq(users.id, id('e2')))
    secret = generateTotpSecret()
    await db().update(users).set({ role: 'owner', isAdmin: true, managerId: null, passwordHash: 'x',
      totpEnabled: true, totpSecretEnc: encryptSecret(secret, key), totpLastStep: null }).where(eq(users.id, id('o')))
    await db().update(users).set({ role: 'member', managerId: id('m1'), isAdmin: false, adminRights: {} }).where(eq(users.id, id('e2')))
    await db().delete(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))
    await db().delete(loginAttempts).where(eq(loginAttempts.login, 'o'))
    const recovery = generateRecoveryCodes(4)
    codes = recovery.codes
    await db().insert(recoveryCodes).values(recovery.hashes.map(codeHash => ({ userId: id('o'), codeHash })))
  })
  const preview = async () => success(await mcp.tool('o', 'preview_owner_transfer', { person: 'e2' })).preview as OwnershipPreviewDto
  const confirm = (proof: OwnershipPreviewDto, args: Record<string, unknown> = {}) => mcp.tool('o', 'confirm_owner_transfer', {
    person: 'e2', preview_token: proof.previewToken, recovery_code: codes[0], ...args,
  })
  const context = async () => {
    const access = await mcp.tokenFor('o')
    const actor = (await authenticateAccessToken(db(), access))!
    return { actor, credential: actor.credential, ip: null } satisfies OwnershipContext
  }
  const service = () => new OwnershipService(db(), key)

  it('previews with the existing CLI access row and refuses admin or all granular rights', async () => {
    const proof = await preview()
    expect(proof).toMatchObject({ oldOwner: { id: id('o') }, newOwner: { id: id('e2') }, canConfirm: true })
    expect(proof.accountChanges).toHaveLength(2)
    expect(JSON.stringify(proof)).not.toMatch(/sessionId|tokenId|clientId|password|secret|recovery|totp/i)
    await db().update(users).set({ adminRights: Object.fromEntries(ADMIN_RIGHT_KEYS.map(right => [right, true])) }).where(eq(users.id, id('l2')))
    for (const who of ['adm', 'l2'] as const) {
      const denied = await mcp.tool(who, 'preview_owner_transfer', { person: 'e2' })
      expect(denied.structuredContent).toMatchObject({ category: 'forbidden' })
      expect(text(denied)).not.toContain(proof.previewToken)
      expect(text(denied)).not.toMatch(/План передачи|Изменения учёток|preview_token=|can_confirm=/)
      expect((await mcp.tool(who, 'confirm_owner_transfer', { person: 'e2', preview_token: proof.previewToken, recovery_code: codes[0] })).isError).toBe(true)
    }
  })

  it('retains the strict legacy MCP shape and sparse delta when the common service adds a full tree snapshot', async () => {
    const full = await service().preview(await context(), { targetUserId: id('e2') })
    expect(full.treeSnapshot).toHaveLength(Object.keys(mcp.company.ids).length)
    const proof = await preview() // The MCP runtime validates every success against its strict published schema.
    expect(Object.keys(proof).sort()).toEqual(['previewToken', 'oldOwner', 'newOwner', 'accountChanges', 'treeChanges', 'canConfirm', 'conflicts'].sort())
    expect(proof.treeSnapshot).toBeUndefined()
    expect(proof.treeChanges).toEqual(full.treeChanges)
    expect(proof.accountChanges).toEqual(full.accountChanges)
  })

  it('binds proof to the exact access token and client, not merely the owner account', async () => {
    const proof = await preview(), token = await mcp.tokenFor('o')
    const otherToken = await mcp.rpc(token, 'tools/call', { name: 'confirm_owner_transfer', arguments: {
      person: 'e2', preview_token: proof.previewToken, recovery_code: codes[0],
    } })
    expect(otherToken.json().result.structuredContent).toMatchObject({ code: 'stale_preview' })
    const otherClient = await mcp.chatgpt.tool('o', 'confirm_owner_transfer', { person: 'e2', preview_token: proof.previewToken, recovery_code: codes[0] })
    expect(otherClient.structuredContent).toMatchObject({ code: 'stale_preview' })
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))).toHaveLength(4)
  })

  it('shows exact head conflicts in text and refuses confirmation arguments read from that text', async () => {
    const [unit] = await db().insert(units).values({ name: 'Отдел с конфликтом передачи', headUserId: id('m1') }).returning()
    await db().update(users).set({ unitId: unit!.id }).where(eq(users.id, id('e2')))
    try {
      const result = await mcp.tool('o', 'preview_owner_transfer', { person: 'e2' })
      expect(result.isError, text(result)).toBeUndefined()
      const body = text(result)
      expect(body).toContain('Конфликты (1)')
      expect(body).toContain('Отдел с конфликтом передачи')
      expect(body).toContain(`unit_id=${unit!.id}`)
      expect(body).toContain(`head_user_id=${id('m1')}`)
      expect(body).toContain(`user_ids=${id('e2')}`)
      expect(body).toContain('сотрудники окажутся вне ветки главы (reason=outside_head)')
      expect(body).toContain('can_confirm=false')
      const confirmation = await mcp.tool('o', 'confirm_owner_transfer', {
        person: body.match(/^person=([0-9a-f-]{36})$/m)?.[1],
        preview_token: body.match(/^preview_token=(\d+\.[a-f0-9]{64})$/m)?.[1], recovery_code: codes[0],
      })
      expect(confirmation.isError).toBe(true)
      expect(confirmation.structuredContent).toMatchObject({ code: 'unit_head_conflict' })
      expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))).toHaveLength(4)
    } finally {
      await db().update(users).set({ unitId: null }).where(eq(users.id, id('e2')))
      await db().delete(units).where(eq(units.id, unit!.id))
    }
  })

  it('rechecks token revocation and expiry inside preview/confirmation after authentication', async () => {
    for (const invalid of ['revoked', 'expired'] as const) {
      const ctx = await context()
      const proof = await service().preview(ctx, { targetUserId: id('e2') })
      await db().update(oauthTokens).set(invalid === 'revoked' ? { revokedAt: new Date() } : { expiresAt: new Date(Date.now() - 1) })
        .where(eq(oauthTokens.id, ctx.credential.tokenId))
      await expect(service().preview(ctx, { targetUserId: id('e2') })).rejects.toMatchObject({ status: 401 })
      await expect(service().confirm(ctx, { targetUserId: id('e2'), previewToken: proof.previewToken, recoveryCode: codes[0] })).rejects.toMatchObject({ status: 401 })
    }
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))).toHaveLength(4)
  })

  it('cannot reuse a web preview over MCP, or an MCP preview over a genuine web session', async () => {
    const web = await mcp.company.call('o', 'POST', '/api/admin/ownership/preview', { targetUserId: id('e2') })
    expect(web.statusCode).toBe(200)
    expect((await confirm(web.json())).structuredContent).toMatchObject({ code: 'stale_preview' })
    const proof = await preview()
    const cross = await mcp.company.call('o', 'POST', '/api/admin/ownership/confirm', { targetUserId: id('e2'), previewToken: proof.previewToken, recoveryCode: codes[0] })
    expect(cross.statusCode).toBe(409)
  })

  it('rejects changed targets, changed structure, expired or tampered proofs without consuming a factor', async () => {
    const proof = await preview()
    expect((await confirm(proof, { person: 'e3' })).structuredContent).toMatchObject({ code: 'stale_preview' })
    expect((await confirm(proof, { preview_token: proof.previewToken + '.tampered' })).structuredContent).toMatchObject({ code: 'stale_preview' })
    await db().update(users).set({ jobTitle: 'Changed structure-visible name', firstName: 'Changed' }).where(eq(users.id, id('e3')))
    expect((await confirm(proof)).structuredContent).toMatchObject({ code: 'stale_preview' })
    const fresh = await preview(), now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000)
    try { expect((await confirm(fresh)).structuredContent).toMatchObject({ code: 'stale_preview' }) } finally { vi.restoreAllMocks() }
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))).toHaveLength(4)
  })

  it('requires exactly one factor, keeps TOTP replay protection and commits failed-attempt counters', async () => {
    const now = Math.floor(Date.now() / 30_000) * 30_000 + 5000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const proof = await preview(), code = totpCode(secret, Date.now())
    expect((await confirm(proof, { code })).structuredContent).toMatchObject({ category: 'validation' })
    expect((await confirm(proof, { recovery_code: undefined })).structuredContent).toMatchObject({ category: 'validation' })
    const step = Math.floor(Date.now() / 30_000)
    await db().update(users).set({ totpLastStep: step }).where(eq(users.id, id('o')))
    expect((await confirm(proof, { recovery_code: undefined, code })).structuredContent).toMatchObject({ code: 'invalid_code' })
    expect(await db().select().from(loginAttempts).where(eq(loginAttempts.login, 'o'))).toHaveLength(1)
    const { verifySecondFactor } = await import('../modules/auth/service')
    const [owner] = await db().select().from(users).where(eq(users.id, id('o')))
    expect(await verifySecondFactor(db(), owner!, secret, { recoveryCode: codes[0] }, Date.now())).toBe(true)
    expect((await confirm(proof)).structuredContent).toMatchObject({ code: 'invalid_code' })
  })

  it('atomically transfers once, consumes one recovery code, preserves safe provenance and replays only a receipt', async () => {
    const previewResult = await mcp.tool('o', 'preview_owner_transfer', { person: 'e2' })
    expect(previewResult.isError, text(previewResult)).toBeUndefined()
    const body = text(previewResult), keyId = 'owner-transfer-durable37'
    const personFromText = body.match(/^person=([0-9a-f-]{36})$/m)?.[1]
    const proofFromText = body.match(/^preview_token=(\d+\.[a-f0-9]{64})$/m)?.[1]
    expect(personFromText).toBe(id('e2'))
    expect(proofFromText).toBeDefined()
    expect(body).toContain(`Сотрудник id ${id('o')}: роль собственник (role=owner)`)
    expect(body).toContain('→ роль сотрудник (role=member)')
    expect(body).toContain(`руководитель ID ${id('m1')} → нет; уровень 3 → 0`)
    expect(body).toContain('can_confirm=true')
    expect(body).toContain('Конфликтов нет')
    const args = { person: personFromText, preview_token: proofFromText, recovery_code: codes[0], request_id: keyId }
    const result = await mcp.tool('o', 'confirm_owner_transfer', args)
    expect(success(result)).toEqual({ transferred: true })
    expect((await db().select().from(users).where(eq(users.id, id('e2'))))[0]).toMatchObject({ role: 'owner', isAdmin: true, managerId: null })
    expect((await db().select().from(users).where(eq(users.id, id('o'))))[0]).toMatchObject({ role: 'member', isAdmin: true, managerId: id('e2') })
    expect(await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, id('o')))).toHaveLength(3)
    const rows = await db().select().from(adminJournal).where(and(eq(adminJournal.action, 'ownership_transferred'), eq(adminJournal.actorId, id('o'))))
    expect(rows.at(-1)).toMatchObject({ via: 'нейросеть', basis: 'собственник' })
    expect(JSON.stringify(rows)).not.toContain(codes[0])
    expect(JSON.stringify(rows)).not.toMatch(/sessionId|tokenId|clientId|previewToken|recovery|totp|password/i)
    expect(success(await mcp.tool('o', 'confirm_owner_transfer', args))).toEqual({ repeated: true })
    expect((await mcp.tool('o', 'confirm_owner_transfer', { ...args, request_id: undefined })).structuredContent).toMatchObject({ category: 'forbidden' })
  })
})
