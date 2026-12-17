import { randomUUID } from 'node:crypto'
import { ADMIN_RIGHT_KEYS } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { adminJournal, invites, mcpRequests, pushSubscriptions, sessions, units, users } from '../db/schema'
import { liveHub } from '../modules/chats/hub'
import { updateUser } from '../modules/people/service'
import { holdLock, observed, waitForLockWaiters } from '../test/races'
import { TEST_DATABASE_URL } from '../test/test-db'
import { ok, once } from './common'
import { authenticateAccessToken } from './oauth-store'
import { text, useMcp, type ToolResult } from './test-helpers'

const ADMIN_TOOLS = ['list_pending_invites', 'get_admin_journal', 'get_person_rights', 'invite_person', 'update_person_profile',
  'update_person_structure', 'set_person_rights', 'set_person_admin', 'block_person', 'unblock_person', 'reissue_person_invite',
  'issue_person_password_link', 'revoke_pending_invite', 'revoke_person_web_sessions', 'preview_owner_transfer', 'confirm_owner_transfer']
const success = (result: ToolResult) => { expect(result.isError, text(result)).toBeUndefined(); return result.structuredContent! }

describe.skipIf(!TEST_DATABASE_URL)('MCP administrative adapters on private Postgres5433', { timeout: 60_000 }, () => {
  const mcp = useMcp()
  const db = () => mcp.testDb.db
  const id = (who: keyof typeof mcp.company.ids) => mcp.company.ids[who]
  const row = async () => (await db().select().from(users).where(eq(users.id, id('e2'))))[0]!
  const journal = () => db().select().from(adminJournal).where(eq(adminJournal.targetId, id('e2')))
  const receipt = async (key: string) => (await db().select().from(mcpRequests).where(eq(mcpRequests.key, key)))[0]!
  let serial = 0
  beforeEach(async () => {
    vi.restoreAllMocks()
    await db().update(users).set({ isAdmin: false, adminRights: {}, disabledAt: null, firstName: 'E2', managerId: id('m1'), unitId: null,
      passwordHash: 'x', totpEnabled: false, lastLoginAt: null }).where(eq(users.id, id('e2')))
    await db().update(users).set({ isAdmin: true, adminRights: {}, disabledAt: null }).where(eq(users.id, id('adm')))
    await db().update(users).set({ adminRights: {} }).where(eq(users.id, id('l2')))
  })

  it('publishes sixteen distinct strict adapters and two extended people tools with typed outputs', async () => {
    const tools = await mcp.tools()
    for (const name of [...ADMIN_TOOLS, 'list_people', 'get_person']) {
      const entry = tools.find(tool => tool.name === name)!
      expect(entry, name).toBeDefined()
      expect(tools.filter(tool => tool.name === name)).toHaveLength(1)
      expect(entry.inputSchema.additionalProperties, name).toBe(false)
      expect(entry.outputSchema, name).toMatchObject({ type: 'object', additionalProperties: false })
      expect(entry.description, name).toMatch(/[а-яё]/i)
    }
    expect(tools.find(tool => tool.name === 'confirm_owner_transfer')!.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
    expect(tools.find(tool => tool.name === 'preview_owner_transfer')!.annotations).toMatchObject({ readOnlyHint: true })
  })

  it.each(ADMIN_TOOLS)('%s rejects caller-provided transport identity before any mutation', async name => {
    const before = await journal()
    const result = await mcp.tool('o', name, { sessionId: randomUUID(), credential: { kind: 'mcp', tokenId: randomUUID() } })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ category: 'validation' })
    expect(await journal()).toEqual(before)
  })

  it('extends people reads with account status without exposing hashes or widening disabled visibility', async () => {
    const active = success(await mcp.tool('e1', 'list_people')).people as { id: string }[]
    expect(active.some(person => person.id === id('x'))).toBe(false)
    expect((await mcp.tool('e1', 'list_people', { include_disabled: true })).structuredContent).toMatchObject({ category: 'forbidden' })
    const all = success(await mcp.tool('adm', 'list_people', { include_disabled: true })).people as { id: string; disabled: boolean }[]
    expect(all.find(person => person.id === id('x'))).toMatchObject({ disabled: true, status: 'disabled' })
    const card = success(await mcp.tool('adm', 'get_person', { person: id('x'), include_disabled: true }))
    expect(card.person).toMatchObject({ disabled: true, sign_in_set: false, status: 'disabled' })
    expect(JSON.stringify(card)).not.toMatch(/password|token|session|totp|recovery/i)
    const cardText = text(await mcp.tool('adm', 'get_person', { person: id('x'), include_disabled: true }))
    expect(cardText).toContain('Статус: отключён (status=disabled)')
    expect(cardText).toContain('вход с паролем и 2FA не настроен (sign_in_set=false)')
    const listText = text(await mcp.tool('adm', 'list_people', { include_disabled: true, query: 'x' }))
    expect(listText).toContain(`(id ${id('x')})`)
    expect(listText).toContain('status=disabled')
    expect(listText).toContain('sign_in_set=false')
    expect(listText).toContain('last_login_at=null')
  })

  it('creates a manually delivered invite once, persists no URL, lists no secrets and revokes the exact invitation', async () => {
    const request = `invite-once-${++serial}`
    const args = { login: `mcp_invited_${serial}`, first_name: 'Новый', last_name: 'Сотрудник', manager: 'm1', request_id: request }
    const created = success(await mcp.tool('adm', 'invite_person', args))
    expect(created).toMatchObject({ link_delivery: 'manual', invite_url: expect.stringContaining('/invite/') })
    expect((await receipt(request)).executedAt).not.toBeNull()
    expect((await receipt(request)).result!.structuredContent).toEqual({ repeated: true })
    expect(JSON.stringify((await receipt(request)).result)).not.toContain(created.invite_url)
    expect(success(await mcp.tool('adm', 'invite_person', args))).toEqual({ repeated: true })
    expect(await db().select().from(users).where(eq(users.login, args.login))).toHaveLength(1)
    const listing = await mcp.tool('adm', 'list_pending_invites')
    const pending = success(listing).invites as { id: string; userId: string }[]
    const link = pending.find(invite => invite.userId === created.person.id)!
    expect(link).toBeDefined()
    expect(JSON.stringify(pending)).not.toMatch(/inviteUrl|token|hash|https:/)
    expect(success(await mcp.tool('adm', 'get_person', { person: created.person.id })).person.status).toBe('invited')
    // A client that discards structuredContent still obtains the exact revocation argument.
    const inviteLine = text(listing).split('\n').find(line => line.includes(`логин ${args.login},`))!
    const inviteIdFromText = inviteLine.match(/invite_id=([0-9a-f-]{36})/)?.[1]
    expect(inviteIdFromText).toBe(link.id)
    expect(inviteLine).toContain('link_delivery=manual')
    expect(inviteLine).toContain('expires_at=')
    expect(inviteLine).not.toContain(created.invite_url)
    const revoked = await mcp.tool('adm', 'revoke_pending_invite', { invite_id: inviteIdFromText, request_id: `revoke-exact-${serial}` })
    success(revoked)
    expect(text(revoked)).toContain(`invite_id=${inviteIdFromText} отозвано`)
    expect(await db().select().from(invites).where(eq(invites.id, link.id))).toEqual([])
    expect((await mcp.tool('adm', 'revoke_pending_invite', { invite_id: link.id })).isError).toBe(true)
  })

  it('keeps admin status owner-only while granular rights stay independent and new profile fields reach the common service', async () => {
    expect((await mcp.tool('adm', 'set_person_admin', { person: 'e2', is_admin: true })).structuredContent).toMatchObject({ category: 'forbidden' })
    success(await mcp.tool('o', 'set_person_admin', { person: 'e2', is_admin: true }))
    expect((await row()).isAdmin).toBe(true)
    success(await mcp.tool('o', 'set_person_admin', { person: 'e2', is_admin: false }))
    const rights = success(await mcp.tool('adm', 'set_person_rights', { person: 'e2', rights: { invite: true } }))
    expect(rights.rights).toMatchObject({ is_admin: false, effective: ['invite'] })
    success(await mcp.tool('m1', 'update_person_profile', { person: 'e2', job_title: 'Координатор' }))
    expect((await row()).jobTitle).toBe('Координатор')
    expect((await mcp.tool('e1', 'update_person_profile', { person: 'e2', first_name: 'Нельзя' })).isError).toBe(true)
    expect((await mcp.tool('adm', 'update_person_profile', { person: 'e2', work_schedule: { days: [1], from: '09:00', to: '18:00', format: 'office', hidden: true } })).isError).toBe(true)
  })

  it('preserves structure, self, head and subordinates restrictions; block/unblock uses the same services', async () => {
    success(await mcp.tool('adm', 'update_person_structure', { person: 'e2', manager: 'm2' }))
    expect((await row()).managerId).toBe(id('m2'))
    expect((await mcp.tool('adm', 'update_person_structure', { person: 'm2', manager: 'e2' })).isError).toBe(true)
    expect((await mcp.tool('adm', 'block_person', { person: 'я' })).isError).toBe(true)
    expect((await mcp.tool('adm', 'block_person', { person: 'm1' })).isError).toBe(true)
    const [unit] = await db().insert(units).values({ name: `Главный-${++serial}`, headUserId: id('e2') }).returning()
    try {
      const forbidden = await mcp.tool('adm', 'block_person', { person: 'e2' })
      expect(forbidden.structuredContent).toMatchObject({ code: 'unit_head_active', details: { unitId: unit!.id } })
    } finally { await db().delete(units).where(eq(units.id, unit!.id)) }
    success(await mcp.tool('adm', 'block_person', { person: 'e2' }))
    expect((await row()).disabledAt).not.toBeNull()
    success(await mcp.tool('adm', 'unblock_person', { person: 'e2' }))
    expect((await row()).disabledAt).toBeNull()
  })

  it('does not promote all granular rights into permission for password, full reset, sessions or ownership', async () => {
    await db().update(users).set({ adminRights: Object.fromEntries(ADMIN_RIGHT_KEYS.map(key => [key, true])) }).where(eq(users.id, id('l2')))
    for (const name of ['issue_person_password_link', 'reissue_person_invite', 'revoke_person_web_sessions', 'preview_owner_transfer']) {
      const result = await mcp.tool('l2', name, { person: 'e2' })
      expect(result.isError, name).toBe(true)
      expect(result.structuredContent, name).toMatchObject({ category: 'forbidden' })
    }
    expect((await row()).passwordHash).toBe('x')
  })

  it('issues a password URL without revoking credentials, and a full reset through the shared account contract', async () => {
    await db().update(users).set({ totpEnabled: true, totpSecretEnc: 'synthetic-opaque-secret-not-read-by-issuance' }).where(eq(users.id, id('e2')))
    const key = `password-link-${++serial}`
    // An earlier block test intentionally revoked the old credential: start this scenario with a live one.
    const access = await mcp.tokenFor('e2')
    expect(await authenticateAccessToken(db(), access)).not.toBeNull()
    const web = await db().select().from(sessions).where(eq(sessions.userId, id('e2')))
    const password = success(await mcp.tool('adm', 'issue_person_password_link', { person: 'e2', request_id: key }))
    expect(password.invite_url).toContain('/password/')
    expect(await db().select().from(sessions).where(eq(sessions.userId, id('e2')))).toEqual(web)
    expect(await authenticateAccessToken(db(), access)).not.toBeNull()
    expect((await receipt(key)).result!.structuredContent).toEqual({ repeated: true })
    success(await mcp.tool('adm', 'reissue_person_invite', { person: 'e2' }))
    expect((await row()).passwordHash).toBeNull()
    expect(await authenticateAccessToken(db(), access)).toBeNull()
    mcp.access.e2 = await mcp.tokenFor('e2')
  })

  it('revokes web sessions only, closes exactly their IDs, keeps OAuth and does not return session identifiers', async () => {
    const access = await mcp.tokenFor('e2')
    expect(await authenticateAccessToken(db(), access)).not.toBeNull()
    const [session] = await db().insert(sessions).values({ userId: id('e2'), tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) }).returning()
    await db().insert(pushSubscriptions).values({ userId: id('e2'), endpoint: `https://example.test/push/${++serial}`, p256dh: 'p', auth: 'a' })
    const close = vi.spyOn(liveHub, 'closeSessions')
    const result = success(await mcp.tool('adm', 'revoke_person_web_sessions', { person: 'e2' }))
    expect(result).toMatchObject({ person_id: id('e2'), revoked_sessions: expect.any(Number) })
    expect(close).toHaveBeenCalledWith(expect.arrayContaining([session!.id]))
    expect(JSON.stringify(result)).not.toContain(session!.id)
    expect(await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, id('e2')))).toEqual([])
    expect(await authenticateAccessToken(db(), access)).not.toBeNull()
  })

  it('records assistant provenance separately from name, basis and profile diff; reads require fresh rights and paginate', async () => {
    success(await mcp.chatgpt.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Предыдущее' }))
    success(await mcp.chatgpt.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Исправлено' }))
    const firstPage = await mcp.tool('adm', 'get_admin_journal', { target_id: id('e2'), limit: 1 })
    const page = success(firstPage)
    expect(page.items[0]).toMatchObject({ via: 'ChatGPT', actor: { name: 'ADM Тестов' }, basis: 'право 3', after: { firstName: 'Исправлено' } })
    expect(page.items[0].after).not.toHaveProperty('via')
    expect(text(firstPage)).toContain('Имя (firstName): «Предыдущее» → «Исправлено»')
    expect(text(firstPage)).toContain('через ChatGPT')
    expect(text(firstPage)).toContain(`target_id=${id('e2')}`)
    const nextBeforeFromText = Number(text(firstPage).match(/next_before=(\d+)/)?.[1])
    expect(nextBeforeFromText).toBe(page.next_before)
    const secondPage = await mcp.tool('adm', 'get_admin_journal', { target_id: id('e2'), limit: 1, before: nextBeforeFromText })
    success(secondPage)
    expect(text(secondPage)).toContain('Имя (firstName): «E2» → «Предыдущее»')
    success(await mcp.company.call('adm', 'PATCH', `/api/users/${id('e2')}`, { firstName: 'Web' }).then(response => {
      expect(response.statusCode).toBe(200)
      return { structuredContent: response.json(), content: [] }
    }))
    const rows = (await journal()).sort((a, b) => a.id - b.id)
    expect(rows.at(-1)!.via).toBeNull()
    const journalDenied = await mcp.tool('e1', 'get_admin_journal')
    expect(journalDenied.structuredContent).toMatchObject({ category: 'forbidden' })
    expect(text(journalDenied)).not.toMatch(/Исправлено|next_before|target_id|action=user_updated/)
    success(await mcp.tool('adm', 'set_person_rights', { person: 'e2', rights: { invite: true, block: false } }))
    const rightsDenied = await mcp.tool('e1', 'get_person_rights', { person: 'e2' })
    expect(rightsDenied.structuredContent).toMatchObject({ category: 'forbidden' })
    expect(text(rightsDenied)).not.toMatch(/Личные настройки|Действующие права|invite|block|person_id=/)
    const rightsResult = await mcp.tool('adm', 'get_person_rights', { person: 'e2' })
    expect(success(rightsResult).rights.is_admin).toBe(false)
    expect(text(rightsResult)).toContain(`person_id=${id('e2')}`)
    expect(text(rightsResult)).toContain('Приглашать сотрудников (invite): да')
    expect(text(rightsResult)).toContain('Блокировать и возвращать учётки (block): нет')
    expect(text(rightsResult)).toContain('От отдела: нет')
    expect(text(rightsResult)).toContain('Действующие права: 1. Приглашать сотрудников (invite)')
  })

  it('rolls back journal failure and releases an unexecuted request key', async () => {
    const key = `rollback-${++serial}`, before = await row()
    await db().execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT rejects_mcp_37 CHECK (via IS NULL) NOT VALID`)
    try {
      expect((await mcp.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Rollback', request_id: key })).isError).toBe(true)
    } finally { await db().execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT rejects_mcp_37`) }
    expect(await row()).toEqual(before)
    expect(await receipt(key)).toBeUndefined()
    success(await mcp.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Committed', request_id: key }))
  })

  it('retains an atomic executed receipt after commit/finalizer failure and prevents cross-tool request reuse', async () => {
    const actor = (await authenticateAccessToken(db(), mcp.access.adm!))!
    const kit = { ctx: { actor, db: db() } }
    const key = `crash-after-commit-${++serial}`
    await expect(once(kit, 'update_person_profile', key, async () => {
      await updateUser(db(), actor, id('e2'), { firstName: 'Durable' })
      throw Error('synthetic after commit')
    }, { receiptOnly: true })).rejects.toThrow('synthetic after commit')
    expect((await receipt(key)).executedAt).not.toBeNull()
    expect((await receipt(key)).result).toBeNull()
    const replay = await once(kit, 'update_person_profile', key, async () => { throw Error('executed twice') }, { receiptOnly: true })
    expect(replay.structuredContent).toEqual({ repeated: true })
    expect((await once(kit, 'block_person', key, async () => ok('must not run', {}))).structuredContent).toMatchObject({ code: 'request_id_reused' })
    expect((await row()).firstName).toBe('Durable')
  })

  it('serializes concurrent same-key administrative mutations and refreshes rights after a queued actor loses them', async () => {
    const request = `concurrent-${++serial}`
    const results = await Promise.all([1, 2].map(() => mcp.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Once', request_id: request })))
    expect(results.filter(result => !result.isError && !result.structuredContent?.repeated)).toHaveLength(1)
    expect((await journal()).filter(entry => entry.after?.firstName === 'Once')).toHaveLength(1)
    const gate = await holdLock(mcp.testDb, 'SELECT pg_advisory_xact_lock(2026110601)')
    const pending = observed(mcp.tool('adm', 'update_person_profile', { person: 'e2', first_name: 'Forbidden' }))
    try {
      await waitForLockWaiters(mcp.testDb, 1)
      await db().update(users).set({ isAdmin: false }).where(eq(users.id, id('adm')))
    } finally { await gate.release() }
    expect((await pending).structuredContent).toMatchObject({ category: 'forbidden' })
    expect((await row()).firstName).toBe('Once')
  })
})
