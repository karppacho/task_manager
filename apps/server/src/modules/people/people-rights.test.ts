import { accountActionMessage, ADMIN_RIGHT_KEYS, type CreateUserResponse, type RightsMap, type UserDto } from '@task-manager/shared/model'
import { asc, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { adminJournal, mcpKeys, oauthCodes, oauthTokens, pushSubscriptions, sessions, telegramLinkCodes, telegramLinks, users } from '../../db/schema'
import type { RequestActor } from '../../http/session'
import { authenticateAccessToken, consoleClient, consumeRefreshToken, issueTokens } from '../../mcp/oauth-store'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeOffice, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { resetOwner } from '../auth/service'
import { disableUser, reissueInvite, unblockUser } from './service'

const PUBLIC_URL = 'http://localhost:5173'

/**
 * People on rights (decisions 3 and 5): who invites and whom, which fields of a card whose rights open, blocking
 * and returning accounts, resetting a sign-in. The journal gets exactly one entry for a change and none for a refusal.
 * `m1` and `d1` are managers (the tree alone), `l2` and `e3` are the people whose rights change.
 */
describe.skipIf(!TEST_DATABASE_URL)('people on administrator rights', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string
  let officeId: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    unitId = await makeUnit(testDb.db, 'Кадры')
    officeId = await makeOffice(testDb.db, 'Офис А')
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const entries = () => testDb.db.select().from(adminJournal).orderBy(asc(adminJournal.id))
  const person = (login: string, extra: object = {}) => ({ login, firstName: 'Имя', lastName: login, ...extra })
  const patch = (who: Person, target: Person, payload: object) => company.call(who, 'PATCH', `/api/users/${ids()[target]}`, payload)
  const row = async (who: Person) => (await testDb.db.select().from(users).where(eq(users.id, ids()[who])))[0]!

  async function journaled<T>(act: () => Promise<T>): Promise<{ result: T; written: Awaited<ReturnType<typeof entries>> }> {
    const before = (await entries()).length
    const result = await act()
    return { result, written: (await entries()).slice(before) }
  }

  describe('inviting', () => {
    it('right 1 invites without people below: the invitee goes under the inviter, whatever the form says; department and office are the inviter’s', async () => {
      await grantPerson(testDb.db, ids().e3, { invite: true })
      const { result, written } = await journaled(() =>
        company.call('e3', 'POST', '/api/users', person('hire.one', { managerId: ids().d2, unitId, officeId, jobTitle: 'Слесарь' })),
      )
      expect(result.statusCode, result.body).toBe(201)
      expect(result.json<CreateUserResponse>().user).toMatchObject({ managerId: ids().e3, unitId, officeId, jobTitle: 'Слесарь', isAdmin: false })
      expect(written).toHaveLength(1)
      expect(written[0]).toMatchObject({
        action: 'user_invited',
        actorId: ids().e3,
        targetKind: 'user',
        targetName: 'Имя hire.one',
        after: { login: 'hire.one', managerName: 'E3 Тестов', unitName: 'Кадры', officeName: 'Офис А', isAdmin: false },
        basis: 'право 1',
      })
      await grantPerson(testDb.db, ids().e3, {})
    })

    it('a manager invites under themselves without any right — «по структуре»; the person without people or right 1 does not', async () => {
      const { result, written } = await journaled(() => company.call('m1', 'POST', '/api/users', person('hire.two', { managerId: ids().d2 })))
      expect(result.statusCode, result.body).toBe(201)
      expect(result.json<CreateUserResponse>().user.managerId).toBe(ids().m1)
      expect(written[0]).toMatchObject({ basis: 'по структуре', after: { managerName: 'M1 Тестов', unitName: null, officeName: null } })

      const refused = await journaled(() => company.call('e2', 'POST', '/api/users', person('hire.three')))
      expect(refused.result.statusCode).toBe(403)
      expect(refused.result.json().error).toBe('cannot_invite')
      expect(refused.written).toHaveLength(0)
      // The owner invites in their own words.
      const byOwner = await journaled(() => company.call('o', 'POST', '/api/users', person('hire.four', { managerId: ids().d1 })))
      expect(byOwner.written[0]).toMatchObject({ basis: 'собственник', after: { managerName: 'D1 Тестов' } })
    })

    it('lets right 2 pick the manager — required, active — and checks the department and the office', async () => {
      await grantPerson(testDb.db, ids().l2, { invite: true, set_structure: true })
      const ok = await journaled(() => company.call('l2', 'POST', '/api/users', person('hire.five', { managerId: ids().m2 })))
      expect(ok.result.statusCode, ok.result.body).toBe(201)
      expect(ok.result.json<CreateUserResponse>().user.managerId).toBe(ids().m2)
      expect(ok.written[0]).toMatchObject({ basis: 'право 1, право 2', after: { managerName: 'M2 Тестов' } })

      for (const [why, extra] of [
        ['no manager', {}],
        ['a blocked manager', { managerId: ids().x }],
        ['an unknown manager', { managerId: '00000000-0000-4000-8000-000000000000' }],
        ['an unknown department', { managerId: ids().m2, unitId: '00000000-0000-4000-8000-000000000000' }],
        ['an unknown office', { managerId: ids().m2, officeId: '00000000-0000-4000-8000-000000000000' }],
      ] as const) {
        const bad = await journaled(() => company.call('l2', 'POST', '/api/users', person('hire.bad', extra)))
        expect(bad.result.statusCode, why).toBe(400)
        expect(bad.written, why).toHaveLength(0)
      }
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('puts nobody in the journal when the login is taken', async () => {
      await grantPerson(testDb.db, ids().l2, { invite: true })
      const taken = await journaled(() => company.call('l2', 'POST', '/api/users', person('hire.one')))
      expect(taken.result.statusCode).toBe(409)
      expect(taken.result.json().error).toBe('login_taken')
      expect(taken.written).toHaveLength(0)
      await grantPerson(testDb.db, ids().l2, {})
    })
  })

  describe('the card', () => {
    it('name, job title: the manager above or right 3; never the owner’s card, a peer’s, or one’s own', async () => {
      const byManager = await journaled(() => patch('d1', 'e1', { firstName: 'Новое', jobTitle: 'Старший инженер' }))
      expect(byManager.result.statusCode, byManager.result.body).toBe(200)
      expect(byManager.written).toHaveLength(1)
      expect(byManager.written[0]).toMatchObject({
        action: 'user_updated',
        actorId: ids().d1,
        targetId: ids().e1,
        targetName: 'Новое Тестов',
        before: { firstName: 'E1', jobTitle: 'Роль e1' },
        after: { firstName: 'Новое', jobTitle: 'Старший инженер' },
        basis: 'по структуре',
      })

      await grantPerson(testDb.db, ids().l2, { edit_profile: true })
      const byRight = await journaled(() => patch('l2', 'e3', { lastName: 'Иванов' }))
      expect(byRight.result.statusCode, byRight.result.body).toBe(200)
      expect(byRight.written[0]).toMatchObject({ before: { lastName: 'Тестов' }, after: { lastName: 'Иванов' }, basis: 'право 3' })

      for (const [who, target] of [['e2', 'e1'], ['e1', 'e1'], ['d2', 'e1'], ['m1', 'd1']] as const) {
        const refused = await journaled(() => patch(who, target, { firstName: 'Чужое' }))
        expect(refused.result.statusCode, `${who} → ${target}`).toBe(403)
        expect(refused.written, `${who} → ${target}`).toHaveLength(0)
      }
      // The owner’s card is the owner’s alone: not even an administrator or right 3 changes it.
      for (const who of ['adm', 'l2'] as const) {
        for (const payload of [{ firstName: 'Хозяин' }, { jobTitle: 'Директор' }, { unitId }, { birthDate: '1980-01-01' }]) {
          expect((await patch(who, 'o', payload)).statusCode, `${who} ${Object.keys(payload)}`).toBe(403)
        }
      }
      const own = await journaled(() => patch('o', 'o', { jobTitle: 'Собственник компании' }))
      expect(own.result.statusCode).toBe(200)
      expect(own.written, 'one’s own card is not the journal’s business').toHaveLength(0)
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('manager, department, office: the manager above or right 2; outside their branch a manager needs right 2', async () => {
      const inside = await journaled(() => patch('m1', 'e2', { unitId, officeId }))
      expect(inside.result.statusCode, inside.result.body).toBe(200)
      expect(inside.written[0]).toMatchObject({
        basis: 'по структуре',
        before: { unitId: null, unitName: null, officeId: null, officeName: null },
        after: { unitId, unitName: 'Кадры', officeId, officeName: 'Офис А' },
      })
      expect((await patch('m1', 'e2', { officeId: null })).statusCode).toBe(200)
      expect((await row('e2')).officeId).toBeNull()

      // d1 moves within their own branch, not out of it.
      expect((await patch('d1', 'e2', { managerId: ids().l2 })).statusCode).toBe(200)
      const outside = await journaled(() => patch('d1', 'e2', { managerId: ids().m2 }))
      expect(outside.result.statusCode).toBe(403)
      expect(outside.result.json().message).toBe('Перевести можно только внутри своей ветки')
      expect(outside.written).toHaveLength(0)
      await grantPerson(testDb.db, ids().d1, { set_structure: true })
      const withRight = await journaled(() => patch('d1', 'e2', { managerId: ids().m2 }))
      expect(withRight.result.statusCode, withRight.result.body).toBe(200)
      expect(withRight.written[0]).toMatchObject({ basis: 'право 2', before: { managerId: ids().l2, managerName: 'L2 Тестов' }, after: { managerId: ids().m2, managerName: 'M2 Тестов' } })
      await grantPerson(testDb.db, ids().d1, {})

      // Right 3 is not right 2: it reaches the name, not the place.
      await grantPerson(testDb.db, ids().l2, { edit_profile: true })
      expect((await patch('l2', 'e3', { officeId })).statusCode).toBe(403)
      expect((await patch('l2', 'e3', { managerId: ids().m1 })).statusCode).toBe(403)
      await grantPerson(testDb.db, ids().l2, { set_structure: true })
      expect((await patch('l2', 'e3', { managerId: ids().m1, officeId })).statusCode).toBe(200)
      expect((await patch('l2', 'e3', { firstName: 'Нельзя' })).statusCode, 'right 2 is not right 3').toBe(403)
      // Never a loop, never the owner.
      expect((await patch('l2', 'm1', { managerId: ids().e1 })).json().error).toBe('manager_cycle')
      expect((await patch('l2', 'o', { managerId: ids().d1 })).statusCode).toBe(403)
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('right 2 moves people between other branches, never a person from outside under the one who moves them or into their branch — that is for an administrator or the owner; a manager keeps to their own branch', async () => {
      const p1 = await pending('mover.one')
      const p2 = await pending('mover.two')
      const p3 = await pending('mover.three')
      const sub = await pending('mover.sub')
      // l2 leads `sub`: the clerk has a branch of their own.
      expect((await company.call('adm', 'PATCH', `/api/users/${sub}`, { managerId: ids().l2 })).statusCode).toBe(200)
      const move = (who: Person, target: string, managerId: string) => company.call(who, 'PATCH', `/api/users/${target}`, { managerId })
      const managerOf = async (id: string) => (await testDb.db.select({ managerId: users.managerId }).from(users).where(eq(users.id, id)))[0]!.managerId
      await grantPerson(testDb.db, ids().l2, { set_structure: true })

      // The person from outside: not under the clerk, not under the clerk’s man — the words say who can.
      const under = await journaled(() => move('l2', p1, ids().l2))
      expect(under.result.statusCode).toBe(403)
      expect(under.result.json().message).toBe('Перевести человека к себе или в свою ветку может только администратор')
      expect(under.written).toHaveLength(0)
      const intoBranch = await move('l2', p1, sub)
      expect(intoBranch.statusCode).toBe(403)
      expect(intoBranch.json().message).toBe('Перевести человека к себе или в свою ветку может только администратор')
      expect(await managerOf(p1)).toBe(ids().m2)

      // Between other people’s branches it is right 2’s: allowed. The clerk’s own man may leave the branch, too.
      const between = await journaled(() => move('l2', p1, ids().m1))
      expect(between.result.statusCode, between.result.body).toBe(200)
      expect(between.written[0]).toMatchObject({ basis: 'право 2', after: { managerId: ids().m1 } })
      expect((await move('l2', sub, ids().m2)).statusCode).toBe(200)
      await grantPerson(testDb.db, ids().l2, {})

      // An administrator and the owner put anyone under themselves; a manager moves inside their own branch.
      expect((await move('adm', p2, ids().adm)).statusCode).toBe(200)
      expect(await managerOf(p2)).toBe(ids().adm)
      expect((await move('o', p3, ids().o)).statusCode).toBe(200)
      const p4 = await pending('mover.four', { managerId: ids().m1 })
      const inside = await journaled(() => move('d1', p4, ids().l2))
      expect(inside.result.statusCode, inside.result.body).toBe(200)
      expect(inside.written[0]).toMatchObject({ basis: 'по структуре' })
      // A manager without right 2 does not reach out of the branch, nor take a person from outside (p2 is under adm) into it.
      expect((await move('d1', p4, ids().m2)).statusCode).toBe(403)
      expect((await move('d1', p2, ids().d1)).statusCode).toBe(403)
    })

    it('birthday and schedule: the person, the manager above or right 3; the person’s own are not the journal’s business', async () => {
      const own = await journaled(() => patch('e1', 'e1', { birthDate: '1991-07-07', workSchedule: { days: [1, 2, 3], from: '09:00', to: '18:00', format: 'office' } }))
      expect(own.result.statusCode, own.result.body).toBe(200)
      expect(own.written).toHaveLength(0)
      const contacts = await journaled(() => company.call('e1', 'PATCH', '/api/users/me', { phone: '+7 900 000-00-00' }))
      expect(contacts.result.statusCode).toBe(200)
      expect(contacts.written).toHaveLength(0)

      await grantPerson(testDb.db, ids().l2, { edit_profile: true })
      const byRight = await journaled(() => patch('l2', 'e1', { birthDate: '1990-01-01' }))
      expect(byRight.result.statusCode, byRight.result.body).toBe(200)
      // The journal is read by right 10, the birthday only by right 3 and those above: it says whether there is one, never which.
      expect(byRight.written[0]).toMatchObject({ before: { birthDate: 'set' }, after: { birthDate: 'set' }, basis: 'право 3' })
      const cleared = await journaled(() => patch('l2', 'e1', { birthDate: '' }))
      expect(cleared.written[0]).toMatchObject({ before: { birthDate: 'set' }, after: { birthDate: null } })
      const given = await journaled(() => patch('l2', 'e1', { birthDate: '1992-02-02' }))
      expect(given.written[0]).toMatchObject({ before: { birthDate: null }, after: { birthDate: 'set' } })
      const listing = await company.call('adm', 'GET', '/api/admin/journal?limit=100')
      expect(listing.statusCode).toBe(200)
      for (const date of ['1990-01-01', '1991-07-07', '1992-02-02']) expect(listing.body, date).not.toContain(date)
      // The schedule given again as it is: no change, no entry.
      const again = await journaled(() => patch('l2', 'e1', { workSchedule: { days: [3, 2, 1], from: '09:00', to: '18:00', format: 'office' } }))
      expect(again.result.statusCode).toBe(200)
      expect(again.written).toHaveLength(0)
      await grantPerson(testDb.db, ids().l2, {})

      for (const who of ['e2', 'd2', 'l2'] as const) {
        expect((await patch(who, 'e1', { birthDate: '2000-01-01' })).statusCode, who).toBe(403)
        expect((await patch(who, 'e1', { workSchedule: null })).statusCode, who).toBe(403)
      }
    })

    it('writes one entry for a request, with what changed and every power it used; none when nothing changes', async () => {
      await grantPerson(testDb.db, ids().l2, { edit_profile: true, set_structure: true })
      // The first name and the office are given as they already are: not part of the entry.
      const changed = await journaled(() => patch('l2', 'e3', { lastName: 'Петров', firstName: 'E3', officeId, unitId }))
      expect(changed.result.statusCode, changed.result.body).toBe(200)
      expect(changed.written).toHaveLength(1)
      expect(Object.keys(changed.written[0]!.after!).sort()).toEqual(['lastName', 'unitId', 'unitName'])
      expect(changed.written[0]).toMatchObject({ basis: 'право 2, право 3', before: { lastName: 'Иванов', unitId: null }, after: { lastName: 'Петров', unitId, unitName: 'Кадры' } })
      const same = await journaled(() => patch('l2', 'e3', { lastName: 'Петров' }))
      expect(same.result.statusCode).toBe(200)
      expect(same.written).toHaveLength(0)
      await grantPerson(testDb.db, ids().l2, {})
      await place(testDb.db, ids().e3, { unitId: null })
    })

    it('answers a text the database refuses — a NUL character — with 400, not 500, and writes nothing', async () => {
      const before = await row('e1')
      const bad = 'Ив\u0000ан'
      for (const [what, response] of [
        ['a first name', await patch('d1', 'e1', { firstName: bad })],
        ['a job title', await patch('d1', 'e1', { jobTitle: bad })],
        ['an invitation', await company.call('adm', 'POST', '/api/users', person('nul.hire', { managerId: ids().m2, jobTitle: bad }))],
      ] as const) {
        expect(response.statusCode, what).toBe(400)
        expect(response.json(), what).toMatchObject({ error: 'validation', message: 'В тексте есть недопустимый символ' })
      }
      const after = await row('e1')
      expect({ firstName: after.firstName, jobTitle: after.jobTitle }).toEqual({ firstName: before.firstName, jobTitle: before.jobTitle })
      expect(await testDb.db.select().from(users).where(eq(users.login, 'nul.hire'))).toHaveLength(0)
    })

    it('leaves no change without its entry', async () => {
      await grantPerson(testDb.db, ids().l2, { edit_profile: true })
      await testDb.db.execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT journal_refuses CHECK (action <> 'user_updated') NOT VALID`)
      try {
        const failed = await journaled(() => patch('l2', 'e3', { lastName: 'Сидоров' }))
        expect(failed.result.statusCode).toBe(500)
        expect(failed.written).toHaveLength(0)
        expect((await row('e3')).lastName).toBe('Петров')
      } finally {
        await testDb.db.execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT journal_refuses`)
      }
      await grantPerson(testDb.db, ids().l2, {})
    })
  })

  /** Everything that lets an account or its assistants in: a session, tokens, a key, a code, Telegram, a push. */
  async function giveWays(who: Person) {
    const client = await consoleClient(testDb.db)
    const tokens = await issueTokens(testDb.db, { clientRowId: client.id, userId: ids()[who], scope: null })
    await testDb.db.insert(mcpKeys).values({ userId: ids()[who], keyHash: `key-${who}`, label: 'ключ' })
    await testDb.db.insert(oauthCodes).values({
      codeHash: `code-${who}`, clientId: client.id, userId: ids()[who], redirectUri: 'http://localhost/cb', codeChallenge: 'x', expiresAt: new Date(Date.now() + 60_000),
    })
    await testDb.db.insert(telegramLinks).values({ userId: ids()[who], chatId: 7_000_000 + Math.floor(Math.random() * 1000) })
    await testDb.db.insert(telegramLinkCodes).values({ codeHash: `tg-${who}`, userId: ids()[who], expiresAt: new Date(Date.now() + 60_000) })
    await testDb.db.insert(pushSubscriptions).values({ userId: ids()[who], endpoint: `https://push.example/${who}`, p256dh: 'p', auth: 'a' })
    return tokens
  }

  const waysLeft = async (who: Person) => ({
    sessions: (await testDb.db.select().from(sessions).where(eq(sessions.userId, ids()[who]))).length,
    liveTokens: (await testDb.db.select().from(oauthTokens).where(eq(oauthTokens.userId, ids()[who]))).filter((token) => token.revokedAt === null).length,
    liveKeys: (await testDb.db.select().from(mcpKeys).where(eq(mcpKeys.userId, ids()[who]))).filter((key) => key.revokedAt === null).length,
    codes: (await testDb.db.select().from(oauthCodes).where(eq(oauthCodes.userId, ids()[who]))).length,
    telegram: (await testDb.db.select().from(telegramLinks).where(eq(telegramLinks.userId, ids()[who]))).length,
    telegramCodes: (await testDb.db.select().from(telegramLinkCodes).where(eq(telegramLinkCodes.userId, ids()[who]))).length,
    pushes: (await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, ids()[who]))).length,
  })
  const NO_WAYS = { sessions: 0, liveTokens: 0, liveKeys: 0, codes: 0, telegram: 0, telegramCodes: 0, pushes: 0 }

  /** A pending invitation made by the owner; `extra` is the form (isAdmin, unit, …). */
  async function pending(login: string, extra: object = {}): Promise<string> {
    const made = await company.call('o', 'POST', '/api/users', person(login, { managerId: ids().m2, ...extra }))
    expect(made.statusCode, made.body).toBe(201)
    return made.json<CreateUserResponse>().user.id
  }

  describe('blocking and returning', () => {
    it('right 4 blocks an account and every way in goes with it; the unblock returns the account and none of the ways', async () => {
      const tokens = await giveWays('e2')
      expect(await waysLeft('e2')).toEqual({ sessions: 1, liveTokens: 2, liveKeys: 1, codes: 1, telegram: 1, telegramCodes: 1, pushes: 1 })
      const credentials = await row('e2')

      expect((await company.call('l2', 'POST', `/api/users/${ids().e2}/disable`)).statusCode, 'without right 4').toBe(403)
      expect((await company.call('d1', 'POST', `/api/users/${ids().e2}/disable`)).statusCode, 'a manager has no such power').toBe(403)
      await grantPerson(testDb.db, ids().l2, { block: true })
      const blocked = await journaled(() => company.call('l2', 'POST', `/api/users/${ids().e2}/disable`))
      expect(blocked.result.statusCode, blocked.result.body).toBe(200)
      expect(blocked.result.json<UserDto>().disabled).toBe(true)
      expect(blocked.written).toHaveLength(1)
      expect(blocked.written[0]).toMatchObject({ action: 'user_blocked', actorId: ids().l2, targetId: ids().e2, targetName: 'E2 Тестов', basis: 'право 4' })
      expect(await waysLeft('e2')).toEqual({ sessions: 0, liveTokens: 0, liveKeys: 0, codes: 0, telegram: 0, telegramCodes: 0, pushes: 0 })
      expect(await authenticateAccessToken(testDb.db, tokens.accessToken)).toBeNull()
      expect(await consumeRefreshToken(testDb.db, tokens.refreshToken!)).toBeNull()
      expect((await company.call('e2', 'GET', '/api/workspace')).statusCode).toBe(401)

      // Blocking again is no new action.
      const twice = await journaled(() => company.call('l2', 'POST', `/api/users/${ids().e2}/disable`))
      expect(twice.result.statusCode).toBe(200)
      expect(twice.written).toHaveLength(0)

      await grantPerson(testDb.db, ids().l2, {})
      expect((await company.call('l2', 'POST', `/api/users/${ids().e2}/unblock`)).statusCode, 'unblock needs right 4').toBe(403)
      await grantPerson(testDb.db, ids().l2, { block: true })
      const back = await journaled(() => company.call('l2', 'POST', `/api/users/${ids().e2}/unblock`))
      expect(back.result.statusCode, back.result.body).toBe(200)
      expect(back.result.json<UserDto>()).toMatchObject({ id: ids().e2, disabled: false })
      expect(back.written).toHaveLength(1)
      expect(back.written[0]).toMatchObject({ action: 'user_unblocked', targetId: ids().e2, basis: 'право 4' })

      // The password and the second factor are as they were; the assistants, Telegram and the session are not back.
      const after = await row('e2')
      expect({ hash: after.passwordHash, secret: after.totpSecretEnc, enabled: after.totpEnabled }).toEqual({
        hash: credentials.passwordHash, secret: credentials.totpSecretEnc, enabled: credentials.totpEnabled,
      })
      expect(await waysLeft('e2')).toEqual({ sessions: 0, liveTokens: 0, liveKeys: 0, codes: 0, telegram: 0, telegramCodes: 0, pushes: 0 })
      expect(await authenticateAccessToken(testDb.db, tokens.accessToken)).toBeNull()
      expect(await consumeRefreshToken(testDb.db, tokens.refreshToken!)).toBeNull()
      expect((await company.call('e2', 'GET', '/api/workspace')).statusCode, 'the old session stays dead').toBe(401)

      const working = await journaled(() => company.call('l2', 'POST', `/api/users/${ids().e2}/unblock`))
      expect(working.result.statusCode, 'someone who works: no change').toBe(200)
      expect(working.written).toHaveLength(0)
      expect((await company.call('l2', 'POST', '/api/users/not-a-uuid/unblock')).statusCode).toBe(404)
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('does not return an account while the manager is blocked (409), then does', async () => {
      const hire = async (login: string, managerId: string) => {
        const made = await company.call('adm', 'POST', '/api/users', person(login, { managerId }))
        expect(made.statusCode, made.body).toBe(201)
        return made.json<CreateUserResponse>().user.id
      }
      const lead = await hire('lead.block', ids().d1)
      const report = await hire('report.block', lead)
      await grantPerson(testDb.db, ids().l2, { block: true })
      const disable = (id: string) => company.call('l2', 'POST', `/api/users/${id}/disable`)
      const unblock = (id: string) => company.call('l2', 'POST', `/api/users/${id}/unblock`)
      // The report first (the lead has people below), then the lead.
      expect((await disable(lead)).statusCode, 'a lead with people below').toBe(409)
      expect((await disable(report)).statusCode).toBe(200)
      expect((await disable(lead)).statusCode).toBe(200)

      const refused = await journaled(() => unblock(report))
      expect(refused.result.statusCode).toBe(409)
      expect(refused.result.json().error).toBe('conflict')
      expect(refused.written).toHaveLength(0)
      expect((await testDb.db.select().from(users).where(eq(users.id, report)))[0]!.disabledAt).not.toBeNull()

      expect((await unblock(lead)).statusCode).toBe(200)
      expect((await unblock(report)).statusCode).toBe(200)
      expect((await testDb.db.select().from(users).where(eq(users.id, report)))[0]!.disabledAt).toBeNull()
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('never blocks the owner, someone with people below them, or the last administrator, and says so', async () => {
      await grantPerson(testDb.db, ids().l2, { block: true })
      expect((await company.call('l2', 'POST', `/api/users/${ids().o}/disable`)).statusCode).toBe(403)
      const busy = await company.call('l2', 'POST', `/api/users/${ids().d2}/disable`)
      expect(busy.statusCode).toBe(409)
      expect(busy.json().error).toBe('has_subordinates')
      await grantPerson(testDb.db, ids().l2, {})
    })

    it('does not block or return an administrator, or someone who holds a right the blocker lacks; an administrator does, and so does a blocker who holds it too', async () => {
      const disable = (who: Person, id: string) => company.call(who, 'POST', `/api/users/${id}/disable`)
      const unblock = (who: Person, id: string) => company.call(who, 'POST', `/api/users/${id}/unblock`)
      await grantPerson(testDb.db, ids().l2, { block: true })

      // An administrator (a pending one: nobody below, nothing to lose) is out of reach of right 4 alone.
      const admin = await pending('stronger.admin', { isAdmin: true })
      const refusedAdmin = await journaled(() => disable('l2', admin))
      expect(refusedAdmin.result.statusCode).toBe(403)
      expect(refusedAdmin.result.json()).toMatchObject({ error: 'forbidden', message: accountActionMessage('block', 'stronger') })
      expect(refusedAdmin.written).toHaveLength(0)
      expect((await disable('adm', admin)).statusCode, 'an administrator blocks an administrator').toBe(200)
      const refusedBack = await journaled(() => unblock('l2', admin))
      expect(refusedBack.result.statusCode).toBe(403)
      expect(refusedBack.result.json().message).toBe(accountActionMessage('unblock', 'stronger'))
      expect(refusedBack.written).toHaveLength(0)
      expect((await unblock('adm', admin)).statusCode).toBe(200)

      // A person with a right the blocker lacks, personal or from a department, the same.
      const holder = await pending('stronger.holder')
      await grantPerson(testDb.db, holder, { see_all_tasks: true })
      expect((await disable('l2', holder)).json().message).toBe(accountActionMessage('block', 'stronger'))
      expect((await disable('adm', holder)).statusCode).toBe(200)
      expect((await unblock('l2', holder)).json().message).toBe(accountActionMessage('unblock', 'stronger'))
      const unit = await makeUnit(testDb.db, 'Контроль')
      await grantUnit(testDb.db, unit, ['see_pulse'])
      const member = await pending('stronger.member', { unitId: unit })
      expect((await disable('l2', member)).statusCode, 'a right from the department').toBe(403)
      // Holding the same rights, the blocker may: the right is not above them.
      await grantPerson(testDb.db, ids().l2, { block: true, see_all_tasks: true, see_pulse: true })
      expect((await disable('l2', member)).statusCode).toBe(200)
      expect((await unblock('l2', holder)).statusCode).toBe(200)
      expect((await unblock('l2', member)).statusCode).toBe(200)

      // Nobody blocks themselves; the last administrator is told that instead (auth.test.ts).
      expect((await disable('l2', ids().l2)).json().message).toBe(accountActionMessage('block', 'own'))
      expect((await disable('adm', ids().adm)).json().message).toBe(accountActionMessage('block', 'own'))
      await grantPerson(testDb.db, ids().l2, {})
      await grantPerson(testDb.db, holder, {})
    })
  })

  describe('resetting a sign-in', () => {
    const reset = (who: Person, target: Person | string) => company.call(who, 'POST', `/api/users/${resolve(target)}/invite`)
    /** A person of the test company by login, or the id of someone made here. */
    const resolve = (target: Person | string): string => (target in ids() ? ids()[target as Person] : target)

    it('is for an administrator or the owner when the account was signed into — right 10, right 1, all the rights without the switch are not enough — and never for oneself', async () => {
      // e3 has a password: someone has signed in with it.
      const everything = Object.fromEntries(ADMIN_RIGHT_KEYS.map((key) => [key, true])) as RightsMap
      for (const rights of [{ invite: true }, { grant_rights: true }, everything]) {
        await grantPerson(testDb.db, ids().l2, rights)
        const refused = await journaled(() => reset('l2', 'e3'))
        expect(refused.result.statusCode, Object.keys(rights).join()).toBe(403)
        expect(refused.result.json()).toMatchObject({ error: 'forbidden', message: accountActionMessage('reissue', 'admin_only') })
        expect(refused.written).toHaveLength(0)
      }
      await grantPerson(testDb.db, ids().l2, {})
      expect((await company.call('e3', 'GET', '/api/workspace')).statusCode, 'nothing was reset').toBe(200)

      const done = await journaled(() => reset('adm', 'e2'))
      expect(done.result.statusCode, done.result.body).toBe(200)
      expect(done.result.json().inviteUrl).toContain('/invite/')
      expect(done.written).toHaveLength(1)
      expect(done.written[0]).toMatchObject({ action: 'invite_reissued', actorId: ids().adm, targetId: ids().e2, basis: 'администратор' })
      expect(done.written[0]!.after).toBeNull()
      expect((await company.call('e2', 'GET', '/api/workspace')).statusCode, 'their sessions are gone').toBe(401)
      const byOwner = await journaled(() => reset('o', 'e3'))
      expect(byOwner.result.statusCode, byOwner.result.body).toBe(200)
      expect(byOwner.written[0]).toMatchObject({ basis: 'собственник' })

      // Nobody resets their own sign-in, including the owner.
      const own = await journaled(() => reset('adm', 'adm'))
      expect(own.result.statusCode).toBe(403)
      expect(own.result.json().message).toBe(accountActionMessage('reissue', 'own'))
      expect(own.written).toHaveLength(0)
      const owner = await reset('o', 'o')
      expect(owner.statusCode).toBe(403)
      expect(owner.json().message).toBe(accountActionMessage('reissue', 'own'))
      expect((await company.call('adm', 'GET', '/api/workspace')).statusCode, 'the administrator is still signed in').toBe(200)
      expect((await company.call('o', 'GET', '/api/workspace')).statusCode, 'the owner is still signed in').toBe(200)
    })

    it('is an administrator’s for another administrator’s account too: equals do not outrank each other', async () => {
      const other = await pending('other.admin', { isAdmin: true })
      await testDb.db.update(users).set({ passwordHash: 'x', lastLoginAt: new Date() }).where(eq(users.id, other))
      expect((await reset('adm', other)).statusCode, 'an administrator resets an administrator').toBe(200)
    })

    it('is right 1 before the first sign-in, and not for a pending administrator, someone with rights of their own or of their department that the inviter lacks', async () => {
      const plain = await pending('plain.pending')
      await grantPerson(testDb.db, ids().l2, { grant_rights: true, block: true })
      const noRight = await journaled(() => reset('l2', plain))
      expect(noRight.result.statusCode, 'right 10 and right 4 are not right 1').toBe(403)
      expect(noRight.result.json().message).toBe(accountActionMessage('reissue', 'no_right'))
      expect(noRight.written).toHaveLength(0)

      await grantPerson(testDb.db, ids().l2, { invite: true })
      const again = await journaled(() => reset('l2', plain))
      expect(again.result.statusCode, again.result.body).toBe(200)
      expect(again.written[0]).toMatchObject({ action: 'invite_reissued', targetId: plain, basis: 'право 1' })

      // Pending, but already an administrator; or holding a right of their own; or in a department that grants one.
      const admin = await pending('pending.admin', { isAdmin: true })
      const holder = await pending('pending.holder')
      await grantPerson(testDb.db, holder, { see_all_tasks: true })
      const unit = await makeUnit(testDb.db, 'Закрытые')
      await grantUnit(testDb.db, unit, ['see_pulse'])
      const member = await pending('pending.member', { unitId: unit })
      for (const [label, target] of [['an administrator', admin], ['a personal right', holder], ['a department’s right', member]] as const) {
        const refused = await journaled(() => reset('l2', target))
        expect(refused.result.statusCode, label).toBe(403)
        expect(refused.result.json().message, label).toBe(accountActionMessage('reissue', 'stronger'))
        expect(refused.written, label).toHaveLength(0)
      }
      // Holding what they hold, the inviter may; a pending administrator still needs an administrator.
      await grantPerson(testDb.db, ids().l2, { invite: true, see_all_tasks: true, see_pulse: true })
      expect((await reset('l2', holder)).statusCode).toBe(200)
      expect((await reset('l2', member)).statusCode).toBe(200)
      expect((await reset('l2', admin)).statusCode).toBe(403)
      expect((await reset('adm', admin)).statusCode).toBe(200)
      await grantPerson(testDb.db, ids().l2, {})
      await grantPerson(testDb.db, holder, {})
    })

    it('says no to a blocked account, an unknown one, and anyone without a right; and takes the rights as they are now', async () => {
      expect((await reset('adm', 'x')).statusCode).toBe(409)
      expect((await company.call('adm', 'POST', '/api/users/not-a-uuid/invite')).statusCode).toBe(404)
      expect((await reset('d1', 'e1')).statusCode).toBe(403)
      // A request that still carries a right taken away meanwhile: the check is made again inside the transaction.
      const plain = await pending('stale.pending')
      const stale: RequestActor = { id: ids().l2, role: 'member', isAdmin: false, rights: ['invite'], sessionId: company.sessionIds.l2! }
      await expect(reissueInvite(testDb.db, stale, plain, { publicUrl: PUBLIC_URL })).rejects.toMatchObject({ status: 403 })
      await expect(disableUser(testDb.db, { ...stale, rights: ['block'] }, plain)).rejects.toMatchObject({ status: 403 })
      await expect(unblockUser(testDb.db, { ...stale, rights: ['block'] }, plain)).rejects.toMatchObject({ status: 403 })
    })

    it('closes every entrance, as blocking does — sessions, assistants’ tokens and keys, Telegram, pushes', async () => {
      const tokens = await giveWays('e1')
      expect(await waysLeft('e1')).toEqual({ sessions: 1, liveTokens: 2, liveKeys: 1, codes: 1, telegram: 1, telegramCodes: 1, pushes: 1 })
      const done = await reset('adm', 'e1')
      expect(done.statusCode, done.body).toBe(200)
      expect(await waysLeft('e1')).toEqual(NO_WAYS)
      expect(await authenticateAccessToken(testDb.db, tokens.accessToken)).toBeNull()
      expect(await consumeRefreshToken(testDb.db, tokens.refreshToken!)).toBeNull()
      const after = await row('e1')
      expect({ hash: after.passwordHash, secret: after.totpSecretEnc, enabled: after.totpEnabled }).toEqual({ hash: null, secret: null, enabled: false })
    })

    it('does the same from the console: the owner’s reset closes the owner’s assistants too', async () => {
      const tokens = await giveWays('o')
      const result = await resetOwner(testDb.db, PUBLIC_URL)
      expect(result?.link.inviteUrl).toContain('/invite/')
      expect(await waysLeft('o')).toEqual(NO_WAYS)
      expect(await authenticateAccessToken(testDb.db, tokens.accessToken)).toBeNull()
      expect(await consumeRefreshToken(testDb.db, tokens.refreshToken!)).toBeNull()
    })
  })
})
