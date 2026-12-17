import { randomBytes } from 'node:crypto'
import type { InviteLinkResponse, MeResponse } from '@task-manager/shared/model'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { DEFAULT_THROTTLE_POLICY, hashToken, totpCode } from '../../auth'
import { loadConfig } from '../../config'
import {
  adminJournal,
  invites,
  loginAttempts,
  mcpKeys,
  pushSubscriptions,
  recoveryCodes,
  sessions,
  telegramLinks,
  userJobTitles,
  userOnboarding,
  users,
} from '../../db/schema'
import { SESSION_COOKIE } from '../../http/session'
import { authenticateAccessToken, consoleClient, issueTokens } from '../../mcp/oauth-store'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'
import { lockAllUsers } from '../people/service'
import { createPasswordLinkForLogin, PASSWORD_LINK_MAX_FAILURES } from './password-link'
import { createOwner, createUserWithInvite, resetAccessInTransaction, type NewUserInput } from './service'

const KEY_BASE64 = randomBytes(32).toString('base64')
const PUBLIC_URL = 'http://localhost:5173'
const PASSWORD = 'correct horse battery'
const NEW_PASSWORD = 'a brand new passphrase'
const LOGIN_LIMIT = DEFAULT_THROTTLE_POLICY.perLogin.maxFailures

interface Person {
  id: string
  login: string
  secret: string
  session: string
  recoveryCodes: string[]
}

/** Postgres SQLSTATE of a rejected query (drizzle wraps the driver’s error in `cause`). */
async function pgCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } }
    return e.cause?.code ?? e.code
  }
  return undefined
}

/** A code that is none of the three the clock accepts (the step before, this one, the next). */
function wrongCode(secret: string): string {
  const valid = [-1, 0, 1].map((step) => totpCode(secret, Date.now() + step * 30_000))
  for (let n = 0; ; n++) {
    const code = String(n).padStart(6, '0')
    if (!valid.includes(code)) return code
  }
}

/**
 * «Новый пароль» (decisions 03.11): an administrator gives a link, the person who forgot the password sets a new one by it and
 * proves it is them with the current code from the app — and only the password and the sign-ins change. The people here register the
 * real way (invitation, code from the app), so the codes are real.
 */
describe.skipIf(!TEST_DATABASE_URL)('«Новый пароль»: the link, the change, and what stays (real Postgres)', { timeout: 120_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let owner: Person
  let admin: Person
  const db = () => testDb.db

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: KEY_BASE64, PUBLIC_URL }), { db: testDb.db })
    await app.ready()
    const created = await createOwner(db(), { login: 'owner', firstName: 'Ольга', lastName: 'Собственник' }, PUBLIC_URL)
    owner = { id: created.user.id, login: 'owner', ...(await onboard(created.inviteUrl)) }
    admin = await register('boss', { isAdmin: true, managerId: owner.id })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  })

  // Failures are counted per login and per address, and every inject() comes from 127.0.0.1.
  beforeEach(async () => {
    await db().delete(loginAttempts)
  })

  // ---------- helpers ----------

  const call = (method: 'GET' | 'POST', url: string, session?: string, payload?: object) =>
    app.inject({ method, url, ...(session ? { headers: { cookie: `${SESSION_COOKIE}=${session}` } } : {}), ...(payload ? { payload } : {}) })
  const cookieOf = (response: LightMyRequestResponse) => response.cookies.find((c) => c.name === SESSION_COOKIE)

  async function onboard(inviteUrl: string): Promise<Omit<Person, 'id' | 'login'>> {
    const token = inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)
    const info = await call('GET', `/api/invites/${token}`)
    const secret = info.json().totpSecret as string
    const accepted = await call('POST', `/api/invites/${token}/accept`, undefined, { password: PASSWORD, code: totpCode(secret, Date.now()), jobTitle: 'Сотрудник' })
    expect(accepted.statusCode, accepted.body).toBe(200)
    return { secret, session: cookieOf(accepted)!.value, recoveryCodes: accepted.json().recoveryCodes }
  }

  async function register(login: string, extra: Partial<NewUserInput> = {}): Promise<Person> {
    const created = await createUserWithInvite(db(), { login, firstName: 'Имя', lastName: login, ...extra }, { createdBy: null, publicUrl: PUBLIC_URL })
    return { id: created.user.id, login, ...(await onboard(created.inviteUrl)) }
  }

  /** The link of «Новый пароль» for `target`, given by `by`; the answer is checked. */
  async function issued(by: Person, target: Person): Promise<{ link: InviteLinkResponse; token: string }> {
    const response = await call('POST', `/api/users/${target.id}/password-link`, by.session)
    expect(response.statusCode, response.body).toBe(200)
    const link = response.json<InviteLinkResponse>()
    return { link, token: link.inviteUrl.slice(`${PUBLIC_URL}/password/`.length) }
  }

  const open = (token: string) => call('GET', `/api/auth/password/${token}`)
  const change = (token: string, payload: object) => call('POST', `/api/auth/password/${token}`, undefined, payload)

  /** A code from the app that the server has not seen yet (the step of the last one used is forgotten, as if time had moved on). */
  async function freshCode(who: Person): Promise<string> {
    await db().update(users).set({ totpLastStep: null }).where(eq(users.id, who.id))
    return totpCode(who.secret, Date.now())
  }

  const userRow = async (who: Person) => (await db().select().from(users).where(eq(users.id, who.id)))[0]!
  const linkRows = (who: Person) => db().select().from(invites).where(and(eq(invites.userId, who.id), eq(invites.kind, 'password')))
  /** The newest link of the person (an earlier one may be used up). */
  const linkRow = async (who: Person) => (await linkRows(who).orderBy(desc(invites.createdAt)))[0]
  const sessionsOf = (who: Person) => db().select().from(sessions).where(eq(sessions.userId, who.id))
  const journalFor = (who: Person, action: string) =>
    db().select().from(adminJournal).where(and(eq(adminJournal.targetId, who.id), eq(adminJournal.action, action))).orderBy(asc(adminJournal.id))
  const failuresOf = async (who: Person) => (await linkRow(who))?.failures

  /** Everything the change must leave as it was: the code from the app, the recovery codes, Telegram, the assistants. */
  async function keepsakes(who: Person) {
    const row = await userRow(who)
    const live = (await db().execute(sql`select count(*)::int as n from oauth_tokens where user_id = ${who.id} and revoked_at is null`)).rows[0] as { n: number }
    return {
      app: [row.totpSecretEnc, row.totpEnabled],
      recovery: (await db().select().from(recoveryCodes).where(eq(recoveryCodes.userId, who.id))).map((code) => code.codeHash).sort(),
      telegram: (await db().select().from(telegramLinks).where(eq(telegramLinks.userId, who.id))).length,
      keys: (await db().select().from(mcpKeys).where(eq(mcpKeys.userId, who.id))).filter((key) => key.revokedAt === null).length,
      tokens: live.n,
    }
  }

  async function giveConnections(who: Person, chatId: number) {
    const client = await consoleClient(db())
    const tokens = await issueTokens(db(), { clientRowId: client.id, userId: who.id, scope: null })
    await db().insert(mcpKeys).values({ userId: who.id, keyHash: `key-${who.login}`, label: 'ключ' })
    await db().insert(telegramLinks).values({ userId: who.id, chatId })
    await db().insert(pushSubscriptions).values({ userId: who.id, endpoint: `https://push.example/${who.login}`, p256dh: 'p', auth: 'a' })
    return tokens
  }

  // ---------- the link ----------

  describe('giving the link', () => {
    it('an administrator or the owner gives it: 72 hours, the address /password/<token>, only the hash stored, one journal entry each', async () => {
      const person = await register('carl')
      const before = Date.now()
      const { link, token } = await issued(admin, person)
      expect(link.inviteUrl).toMatch(new RegExp(`^${PUBLIC_URL}/password/[A-Za-z0-9_-]{43}$`))
      expect(Date.parse(link.expiresAt) - before).toBeGreaterThan(72 * 3_600_000 - 5000)
      expect(Date.parse(link.expiresAt) - before).toBeLessThan(72 * 3_600_000 + 5000)
      expect(await linkRows(person)).toMatchObject([{ kind: 'password', failures: 0, usedAt: null, createdBy: admin.id, tokenHash: hashToken(token) }])

      const entries = await journalFor(person, 'password_link_issued')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ actorId: admin.id, targetKind: 'user', targetName: 'Имя carl', basis: 'администратор', before: null, after: null })

      // The owner’s word is «собственник»; their new link takes the administrator’s away.
      const second = await issued(owner, person)
      expect((await journalFor(person, 'password_link_issued')).at(-1)).toMatchObject({ actorId: owner.id, basis: 'собственник' })
      expect((await open(token)).statusCode, 'the first link is replaced').toBe(410)
      expect((await open(second.token)).statusCode).toBe(200)
      expect(await linkRows(person)).toHaveLength(1)
    })

    it('is not for an ordinary employee or for oneself, including the owner — and nothing is made', async () => {
      const person = await register('dina')
      const peer = await register('peer')
      for (const by of [peer, person]) {
        const refused = await call('POST', `/api/users/${person.id}/password-link`, by.session)
        expect(refused.statusCode).toBe(403)
      }
      const own = await call('POST', `/api/users/${admin.id}/password-link`, admin.session)
      expect(own.statusCode).toBe(403)
      expect(own.json().message).toBe('Себе ссылку для нового пароля выдать нельзя')
      const ofOwner = await call('POST', `/api/users/${owner.id}/password-link`, owner.session)
      expect(ofOwner.statusCode).toBe(403)
      expect(ofOwner.json().message).toBe('Себе ссылку для нового пароля выдать нельзя')
      expect(await linkRows(person)).toHaveLength(0)
      expect(await journalFor(person, 'password_link_issued')).toHaveLength(0)
      expect(await linkRows(owner)).toHaveLength(0)
    })

    it('lets a real administrator issue the owner a new-password link without resetting their sign-in', async () => {
      const { token } = await issued(admin, owner)
      expect((await open(token)).statusCode).toBe(200)
      expect((await call('GET', '/api/auth/me', owner.session)).statusCode).toBe(200)
      expect((await journalFor(owner, 'password_link_issued')).at(-1)).toMatchObject({ actorId: admin.id, basis: 'администратор' })
    })

    it('says 409 to an account that has no password and code from the app — new, or reset — and to a blocked one', async () => {
      const created = await createUserWithInvite(db(), { login: 'newcomer', firstName: 'Нов', lastName: 'Ичок' }, { createdBy: null, publicUrl: PUBLIC_URL })
      const pendingAccount = await call('POST', `/api/users/${created.user.id}/password-link`, admin.session)
      expect(pendingAccount.statusCode).toBe(409)
      expect(pendingAccount.json().message).toContain('не закончил регистрацию')

      const reset = await register('wiped')
      expect((await call('POST', `/api/users/${reset.id}/invite`, admin.session)).statusCode).toBe(200)
      const afterReset = await call('POST', `/api/users/${reset.id}/password-link`, admin.session)
      expect(afterReset.statusCode).toBe(409)
      expect(afterReset.json().message).toContain('не закончил регистрацию')

      const gone = await register('gone')
      expect((await call('POST', `/api/users/${gone.id}/disable`, admin.session)).statusCode).toBe(200)
      const blocked = await call('POST', `/api/users/${gone.id}/password-link`, admin.session)
      expect(blocked.statusCode).toBe(409)
      expect(blocked.json().message).toBe('Пользователь отключён')

      for (const person of [created.user, reset, gone]) expect(await db().select().from(invites).where(and(eq(invites.userId, person.id), eq(invites.kind, 'password')))).toHaveLength(0)
      expect((await call('POST', '/api/users/not-a-uuid/password-link', admin.session)).statusCode).toBe(404)
      expect((await call('POST', '/api/users/00000000-0000-4000-8000-000000000000/password-link', admin.session)).statusCode).toBe(404)
      expect((await call('POST', `/api/users/${gone.id}/password-link`)).statusCode, 'no session').toBe(401)
    })

    it('tells the card whether the link applies: a password and a code from the app, not merely a sign-in in the past', async () => {
      const signedIn = async (id: string) => (await call('GET', `/api/users/${id}`, admin.session)).json().signInSet
      const person = await register('erik')
      expect(await signedIn(person.id)).toBe(true)
      const created = await createUserWithInvite(db(), { login: 'fresh', firstName: 'Нов', lastName: 'Ичок' }, { createdBy: null, publicUrl: PUBLIC_URL })
      expect(await signedIn(created.user.id)).toBe(false)
      // «Сбросить вход» keeps the date of the last sign-in, but there is no password and code any more.
      expect((await call('POST', `/api/users/${person.id}/invite`, admin.session)).statusCode).toBe(200)
      expect((await userRow(person)).lastLoginAt).not.toBeNull()
      expect(await signedIn(person.id)).toBe(false)
      // A yes or no and nothing of the secrets.
      const card = (await call('GET', `/api/users/${person.id}`, admin.session)).body
      expect(card).not.toMatch(/passwordHash|totpSecret|recovery/i)
    })
  })

  describe('opening the link', () => {
    it('shows whose it is and nothing else — not the secret of the app, which the invitation shows', async () => {
      const person = await register('fedor')
      const before = await keepsakes(person)
      const { token } = await issued(admin, person)
      const answer = await open(token)
      expect(answer.statusCode).toBe(200)
      // No cache on the way keeps the answer to an address with a token (review R1).
      expect(answer.headers['cache-control']).toBe('no-store')
      expect(answer.json()).toEqual({ login: 'fedor', firstName: 'Имя', lastName: 'fedor' })
      expect(answer.body).not.toContain(person.secret)
      expect(answer.body).not.toMatch(/totp|otpauth|secret/i)
      // Opening it twice changes nothing.
      expect((await open(token)).json()).toEqual(answer.json())
      expect(await keepsakes(person)).toEqual(before)
      expect(await failuresOf(person)).toBe(0)
    })

    it('does not mix the two kinds of link: an invitation is not a link for a new password, nor the other way', async () => {
      const person = await register('gleb')
      const { token } = await issued(admin, person)
      expect((await call('GET', `/api/invites/${token}`)).statusCode).toBe(410)
      const asInvite = await call('POST', `/api/invites/${token}/accept`, undefined, { password: NEW_PASSWORD, code: await freshCode(person), jobTitle: 'Сотрудник' })
      expect(asInvite.statusCode).toBe(410)
      expect((await open(token)).statusCode).toBe(200)

      const created = await createUserWithInvite(db(), { login: 'hanna', firstName: 'Нов', lastName: 'Ичок' }, { createdBy: null, publicUrl: PUBLIC_URL })
      const inviteToken = created.inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)
      expect((await open(inviteToken)).statusCode).toBe(410)
      expect((await change(inviteToken, { password: NEW_PASSWORD, code: '123456' })).statusCode).toBe(410)
      expect((await call('GET', `/api/invites/${inviteToken}`)).statusCode, 'the invitation itself is fine').toBe(200)
    })

    it('goes by the kind of the row, not only by the state of the account', async () => {
      const stray = (userId: string, kind: 'invite' | 'password', token: string) =>
        db().insert(invites).values({ userId, kind, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 3_600_000) })
      // An invitation row left for an account that has a password and a code: not a link for a new password.
      const person = await register('ivan')
      await stray(person.id, 'invite', 'stray-invitation')
      expect((await open('stray-invitation')).statusCode).toBe(410)
      expect((await change('stray-invitation', { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
      expect((await userRow(person)).totpLastStep, 'the code was not touched').toBeNull()

      // A row of a new password for an account that still waits for its invitation: not an invitation.
      const created = await createUserWithInvite(db(), { login: 'jonas', firstName: 'Нов', lastName: 'Ичок' }, { createdBy: null, publicUrl: PUBLIC_URL })
      await stray(created.user.id, 'password', 'stray-password-link')
      expect((await call('GET', '/api/invites/stray-password-link')).statusCode).toBe(410)
      const accepted = await call('POST', '/api/invites/stray-password-link/accept', undefined, { password: NEW_PASSWORD, code: '123456', jobTitle: 'Сотрудник' })
      expect(accepted.statusCode).toBe(410)
      const [row] = await db().select().from(users).where(eq(users.id, created.user.id))
      expect(row!.totpSecretEnc, 'opening it did not start a registration').toBeNull()
    })

    it('is gone when expired, unknown, or when the account stopped being one the link is for', async () => {
      const person = await register('ilya')
      const { token } = await issued(admin, person)
      expect((await open('no-such-token')).statusCode).toBe(410)
      expect((await change('no-such-token', { password: NEW_PASSWORD, code: '123456' })).statusCode).toBe(410)

      await db().update(invites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invites.userId, person.id))
      expect((await open(token)).statusCode).toBe(410)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
      expect((await userRow(person)).passwordHash).not.toBeNull()
      expect(await failuresOf(person), 'an expired link counts nothing').toBe(0)

      // Valid again, but the account has lost its code from the app (as after a reset that left the row).
      await db().update(invites).set({ expiresAt: new Date(Date.now() + 60_000) }).where(eq(invites.userId, person.id))
      expect((await open(token)).statusCode).toBe(200)
      await db().update(users).set({ totpEnabled: false }).where(eq(users.id, person.id))
      expect((await open(token)).statusCode).toBe(410)
      await db().update(users).set({ totpEnabled: true, disabledAt: new Date() }).where(eq(users.id, person.id))
      expect((await open(token)).statusCode).toBe(410)
    })
  })

  describe('setting the new password', () => {
    it('signs this device in and closes the others; the code from the app, the recovery codes, Telegram and the assistants stay', async () => {
      const person = await register('jana')
      const tokens = await giveConnections(person, 7_100_001)
      // The card of the person (contacts, birthday, schedule, role) is theirs and not the page’s: registering rewrites it, this must not.
      await db()
        .update(users)
        .set({ phone: '+7 900 000-00-00', email: 'jana@example.com', birthDate: '1990-03-14', jobTitle: 'Старший инженер', workSchedule: { days: [1, 2, 3], from: '10:00', to: '19:00', format: 'hybrid' } })
        .where(eq(users.id, person.id))
      const profile = async () => {
        const { phone, email, birthDate, jobTitle, workSchedule, managerId, unitId, officeId, isAdmin } = await userRow(person)
        return { phone, email, birthDate, jobTitle, workSchedule, managerId, unitId, officeId, isAdmin }
      }
      const profileBefore = await profile()
      const titlesBefore = await db().select().from(userJobTitles).where(eq(userJobTitles.userId, person.id))
      const kept = await keepsakes(person)
      expect(kept).toMatchObject({ telegram: 1, keys: 1, tokens: 2 })
      expect(kept.recovery).toHaveLength(10)
      const { token } = await issued(admin, person)

      const previousSessionIds = (await sessionsOf(person)).map((session) => session.id)
      const close = vi.spyOn(liveHub, 'closeSessions')
      const before = Date.now()
      const done = await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })
      expect(done.statusCode, done.body).toBe(200)
      expect(done.json<MeResponse>().me).toMatchObject({ id: person.id, login: 'jana' })
      expect(done.json()).not.toHaveProperty('recoveryCodes')
      const cookie = cookieOf(done)!
      expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' })
      expect(close).toHaveBeenCalledWith(previousSessionIds)
      close.mockRestore()

      // This device is in; the old session is gone; the only session is the new one, and the pushes went with the rest.
      expect((await call('GET', '/api/auth/me', cookie.value)).json().me.login).toBe('jana')
      expect((await call('GET', '/api/auth/me', person.session)).statusCode).toBe(401)
      const families = await sessionsOf(person)
      expect(families).toHaveLength(1)
      expect(families[0]!.refreshStartedAt).toBeInstanceOf(Date)
      // New credentials are kept in the rotating generation table, never in the legacy lookup slot.
      expect(families[0]!.tokenHash).not.toBe(hashToken(cookie.value))
      expect(await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, person.id))).toHaveLength(0)

      // What the reset takes away, this does not.
      expect(await keepsakes(person)).toEqual(kept)
      expect(await authenticateAccessToken(db(), tokens.accessToken)).not.toBeNull()
      expect(await profile()).toEqual(profileBefore)
      expect(await db().select().from(userJobTitles).where(eq(userJobTitles.userId, person.id))).toEqual(titlesBefore)

      // The old password stops working; the new one does, with a recovery code as the second step.
      expect((await call('POST', '/api/auth/login', undefined, { login: 'jana', password: PASSWORD })).statusCode).toBe(401)
      const login = await call('POST', '/api/auth/login', undefined, { login: 'jana', password: NEW_PASSWORD })
      expect(login.statusCode).toBe(200)
      const verified = await call('POST', '/api/auth/verify', undefined, { challenge: login.json().challenge, recoveryCode: person.recoveryCodes[0] })
      expect(verified.statusCode).toBe(200)

      // Used once, then gone — and so is the record of it.
      const row = await userRow(person)
      expect(await linkRow(person)).toMatchObject({ usedAt: expect.any(Date), kind: 'password' })
      expect(row.lastLoginAt!.getTime()).toBeGreaterThanOrEqual(before - 1000)
      expect((await change(token, { password: 'another passphrase', code: await freshCode(person) })).statusCode).toBe(410)
      expect((await open(token)).statusCode).toBe(410)
      const entries = await journalFor(person, 'password_changed_by_link')
      expect(entries).toHaveLength(1)
      expect(entries[0]).toMatchObject({ actorId: person.id, actorName: 'Имя jana', targetName: 'Имя jana', basis: 'по ссылке', before: null, after: null })
    })

    it('does not spend the code on a weak password: it is told first, and the same code goes through afterwards', async () => {
      const person = await register('kira')
      const { token } = await issued(admin, person)
      const code = await freshCode(person)
      const short = await change(token, { password: 'short', code })
      expect(short.statusCode).toBe(400)
      expect(short.json()).toMatchObject({ error: 'weak_password', details: ['too_short'] })
      const sameAsLogin = await change(token, { password: 'KIRA', code })
      expect(sameAsLogin.json().details).toEqual(['too_short', 'equals_login'])
      expect((await change(token, { password: 'kira.kira.kira', code })).statusCode, 'long enough, still not the login').toBe(200)
    })

    it('keeps the code, the link and the password when the password is weak — for the recovery code too', async () => {
      const person = await register('lena')
      const { token } = await issued(admin, person)
      const before = await userRow(person)
      const codes = (await keepsakes(person)).recovery
      expect((await change(token, { password: 'short', recoveryCode: person.recoveryCodes[0] })).statusCode).toBe(400)
      expect((await userRow(person)).totpLastStep).toBe(before.totpLastStep)
      expect((await keepsakes(person)).recovery).toEqual(codes)
      expect(await failuresOf(person)).toBe(0)
      expect((await userRow(person)).passwordHash).toBe(before.passwordHash)
      expect((await change(token, { password: NEW_PASSWORD, recoveryCode: person.recoveryCodes[0] })).statusCode).toBe(200)
    })

    it('takes a recovery code in place of the code from the app, once, whatever the case and dashes', async () => {
      const person = await register('maks')
      const first = await issued(admin, person)
      const code = person.recoveryCodes[3]!
      const lastStep = (await userRow(person)).totpLastStep
      const done = await change(first.token, { password: NEW_PASSWORD, recoveryCode: code.toLowerCase().replaceAll('-', ' ') })
      expect(done.statusCode, done.body).toBe(200)
      expect((await keepsakes(person)).recovery).toHaveLength(9)
      expect((await userRow(person)).totpLastStep, 'the app’s step is not touched').toBe(lastStep)

      // The spent code does not open the next link; another one does.
      const second = await issued(admin, person)
      const again = await change(second.token, { password: 'yet another passphrase', recoveryCode: code })
      expect(again.statusCode).toBe(400)
      expect(again.json().error).toBe('invalid_code')
      expect(await failuresOf(person)).toBe(1)
      expect((await change(second.token, { password: 'yet another passphrase', recoveryCode: person.recoveryCodes[4] })).statusCode).toBe(200)
      expect((await keepsakes(person)).recovery).toHaveLength(8)
    })

    it('wants one of the two: the code from the app or a recovery code — not neither, not both — and a code of six digits', async () => {
      const person = await register('nora')
      const { token } = await issued(admin, person)
      const code = await freshCode(person)
      for (const payload of [{ password: NEW_PASSWORD }, { password: NEW_PASSWORD, code, recoveryCode: person.recoveryCodes[0] }, { password: NEW_PASSWORD, code: '12345' }, { code }, {}]) {
        const refused = await change(token, payload)
        expect(refused.statusCode, JSON.stringify(payload)).toBe(400)
        expect(refused.json().error).toBe('validation')
      }
      expect(await failuresOf(person), 'a malformed request is not an attempt').toBe(0)
    })

    it('refuses a code used before: the code that signed the person in does not change the password', async () => {
      const person = await register('olga2')
      const first = await issued(admin, person)
      const code = await freshCode(person)
      expect((await change(first.token, { password: NEW_PASSWORD, code })).statusCode).toBe(200)

      const second = await issued(admin, person)
      const replay = await change(second.token, { password: 'yet another passphrase', code })
      expect(replay.statusCode).toBe(400)
      expect(replay.json().error).toBe('invalid_code')
      expect(await failuresOf(person)).toBe(1)
      expect((await userRow(person)).passwordHash).not.toBeNull()
    })
  })

  describe('guessing the code', () => {
    it('counts the wrong codes at the link and burns it on the fifth: 400 four times, then 410 with its own words, and even the right code is too late', async () => {
      const person = await register('pavel')
      const { token } = await issued(admin, person)
      const before = await userRow(person)
      const kept = await keepsakes(person)
      for (let attempt = 1; attempt < PASSWORD_LINK_MAX_FAILURES; attempt++) {
        const wrong = await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
        expect(wrong.statusCode, `attempt ${attempt}`).toBe(400)
        expect(wrong.json()).toMatchObject({ error: 'invalid_code', message: 'Неверный код' })
        expect(await failuresOf(person)).toBe(attempt)
      }
      const fifth = await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
      expect(fifth.statusCode).toBe(410)
      expect(fifth.json()).toMatchObject({ error: 'invite_invalid' })
      expect(fifth.json().message).toContain('Ссылка больше не действует')
      expect(fifth.json().message).toContain('администратора')
      expect(await failuresOf(person)).toBe(PASSWORD_LINK_MAX_FAILURES)

      const late = await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })
      expect(late.statusCode).toBe(410)
      expect((await open(token)).statusCode).toBe(410)
      expect(await failuresOf(person), 'nothing counts after the burning').toBe(PASSWORD_LINK_MAX_FAILURES)
      // Nothing of the person changed.
      expect((await userRow(person)).passwordHash).toBe(before.passwordHash)
      expect(await keepsakes(person)).toEqual(kept)
      expect((await call('GET', '/api/auth/me', person.session)).statusCode).toBe(200)

      // A new link from an administrator starts clean.
      const next = await issued(admin, person)
      expect((await change(next.token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(200)
    })

    it('lets the right code through after four wrong ones: the fifth try may be the good one', async () => {
      const person = await register('quinn')
      const { token } = await issued(admin, person)
      for (let attempt = 1; attempt < PASSWORD_LINK_MAX_FAILURES; attempt++) await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
      expect(await failuresOf(person)).toBe(PASSWORD_LINK_MAX_FAILURES - 1)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(200)
    })

    it('counts them in the sign-in’s own allowance too, by login: five at the link and five wrong passwords lock the login', async () => {
      const person = await register('testlogin')
      const { token } = await issued(admin, person)
      for (let attempt = 0; attempt < PASSWORD_LINK_MAX_FAILURES; attempt++) await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
      const recorded = await db().select().from(loginAttempts).where(eq(loginAttempts.login, 'testlogin'))
      expect(recorded).toHaveLength(PASSWORD_LINK_MAX_FAILURES)
      expect(recorded.every((attempt) => !attempt.success && attempt.ip === '127.0.0.1')).toBe(true)

      const wrongPasswords = LOGIN_LIMIT - PASSWORD_LINK_MAX_FAILURES
      for (let attempt = 0; attempt < wrongPasswords; attempt++) {
        expect((await call('POST', '/api/auth/login', undefined, { login: 'testlogin', password: 'not the password' })).statusCode).toBe(401)
      }
      const locked = await call('POST', '/api/auth/login', undefined, { login: 'testlogin', password: PASSWORD })
      expect(locked.statusCode).toBe(429)
    })

    it('accumulates password, second-factor and link failures despite a successful sign-in; two new errors can finish eight earlier ones', async () => {
      const person = await register('accumulated')
      const { token } = await issued(admin, person)
      const challenge = (await call('POST', '/api/auth/login', undefined, { login: person.login, password: PASSWORD })).json().challenge as string
      for (let i = 0; i < 3; i++) {
        expect((await call('POST', '/api/auth/login', undefined, { login: person.login, password: 'wrong password' })).statusCode).toBe(401)
        expect((await call('POST', '/api/auth/verify', undefined, { challenge, code: wrongCode(person.secret) })).statusCode).toBe(401)
      }
      const signedIn = await call('POST', '/api/auth/verify', undefined, { challenge, recoveryCode: person.recoveryCodes[0] })
      expect(signedIn.statusCode, signedIn.body).toBe(200)
      for (let i = 0; i < 2; i++) {
        expect((await call('POST', '/api/auth/login', undefined, { login: person.login, password: 'wrong password' })).statusCode).toBe(401)
      }
      for (let i = 0; i < 2; i++) {
        expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(400)
      }
      expect(await failuresOf(person)).toBe(2)
      const attempts = await db().select().from(loginAttempts).where(eq(loginAttempts.login, person.login))
      expect(attempts.filter((attempt) => !attempt.success)).toHaveLength(10)
      expect(attempts.filter((attempt) => attempt.success)).toHaveLength(1)
      expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(429)
      expect(await failuresOf(person)).toBe(2)
      const reissued = await issued(admin, person)
      expect((await open(token)).statusCode).toBe(410)
      expect(await failuresOf(person)).toBe(0)
      expect((await change(reissued.token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(429)
      expect(await db().select().from(loginAttempts).where(eq(loginAttempts.login, person.login))).toHaveLength(attempts.length)
    })

    it('does not prolong a lock with blocked requests, then locks again after a new failure while history remains in the 15-minute window', async () => {
      const person = await register('lock-again')
      const { token } = await issued(admin, person)
      const start = Date.now()
      const minute = 60_000
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(start)
      try {
        for (let i = 0; i < 8; i++) {
          expect((await call('POST', '/api/auth/login', undefined, { login: person.login, password: 'wrong password' })).statusCode).toBe(401)
        }
        for (let i = 0; i < 2; i++) {
          expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(400)
        }
        vi.setSystemTime(start + 4 * minute)
        const blocked = await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
        expect(blocked.statusCode).toBe(429)
        expect(blocked.json().retryAfterMs).toBe(minute)
        expect(await failuresOf(person)).toBe(2)
        expect(await db().select().from(loginAttempts).where(eq(loginAttempts.login, person.login))).toHaveLength(10)

        vi.setSystemTime(start + 5 * minute)
        expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(400)
        expect(await failuresOf(person)).toBe(3)
        const lockedAgain = await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
        expect(lockedAgain.statusCode).toBe(429)
        expect(lockedAgain.json().retryAfterMs).toBe(5 * minute)

        // At fifteen minutes the original ten failures have left the window; the one at +5 does not lock the person alone.
        vi.setSystemTime(start + 15 * minute)
        expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(400)
        expect(await failuresOf(person)).toBe(4)
        expect((await call('POST', '/api/auth/login', undefined, { login: person.login, password: PASSWORD })).statusCode).toBe(200)
      } finally {
        vi.useRealTimers()
      }
    })

    it('answers 429 when the login is locked, even to the right code, and then counts nothing against the link', async () => {
      const person = await register('sofia')
      const { token } = await issued(admin, person)
      await db().insert(loginAttempts).values(Array.from({ length: LOGIN_LIMIT }, () => ({ login: 'sofia', ip: '127.0.0.1', success: false, at: new Date() })))
      const blocked = await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })
      expect(blocked.statusCode).toBe(429)
      expect(blocked.json()).toMatchObject({ error: 'throttled' })
      expect(blocked.json().retryAfterMs).toBeGreaterThan(0)
      const wrongToo = await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })
      expect(wrongToo.statusCode).toBe(429)
      expect(await failuresOf(person)).toBe(0)
      expect((await userRow(person)).totpLastStep).toBeNull()
      expect((await linkRow(person))?.usedAt).toBeNull()

      // Once the allowance is back, the link is as it was.
      await db().delete(loginAttempts)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(200)
    })

    it('counts by address too: one address that has failed too often gets 429 on any link', async () => {
      const person = await register('timur')
      const { token } = await issued(admin, person)
      const perIp = DEFAULT_THROTTLE_POLICY.perIp.maxFailures
      await db().insert(loginAttempts).values(Array.from({ length: perIp - 1 }, (_, n) => ({ login: `someone.${n}`, ip: '127.0.0.1', success: false, at: new Date() })))
      expect((await change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) })).statusCode).toBe(400)
      const blocked = await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })
      expect(blocked.statusCode).toBe(429)
      expect(await failuresOf(person)).toBe(1)
      const anotherAddress = await app.inject({ method: 'POST', url: `/api/auth/password/${token}`, remoteAddress: '192.0.2.10', payload: { password: NEW_PASSWORD, code: wrongCode(person.secret) } })
      expect(anotherAddress.statusCode, anotherAddress.body).toBe(400)
      expect(await failuresOf(person)).toBe(2)
    })
  })

  describe('losing the link', () => {
    it('a new link takes the old one away', async () => {
      const person = await register('uma')
      const first = await issued(admin, person)
      const second = await issued(admin, person)
      expect((await open(first.token)).statusCode).toBe(410)
      expect((await change(first.token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
      expect(await linkRows(person)).toHaveLength(1)
      expect((await change(second.token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(200)
    })

    it('«Сбросить вход» takes it away, and the registration that follows is the invitation’s', async () => {
      const person = await register('vera')
      const { token } = await issued(admin, person)
      const reset = await call('POST', `/api/users/${person.id}/invite`, admin.session)
      expect(reset.statusCode).toBe(200)
      expect(await linkRows(person)).toHaveLength(0)
      expect((await open(token)).statusCode).toBe(410)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
      expect((await userRow(person)).passwordHash, 'the reset stands').toBeNull()
    })

    it('«Отключить» takes it away, and the return does not bring it back', async () => {
      const person = await register('walt')
      const { token } = await issued(admin, person)
      expect((await call('POST', `/api/users/${person.id}/disable`, admin.session)).statusCode).toBe(200)
      expect(await linkRows(person)).toHaveLength(0)
      expect((await open(token)).statusCode).toBe(410)
      expect((await call('POST', `/api/users/${person.id}/unblock`, admin.session)).statusCode).toBe(200)
      expect((await open(token)).statusCode).toBe(410)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
      // The unblocked account gets a link again, as any other.
      expect((await open((await issued(admin, person)).token)).statusCode).toBe(200)
    })

    it('waits for an administrator’s action that holds the person’s row, then finds the link gone — and the code is not spent', async () => {
      const person = await register('xenia')
      const { token } = await issued(admin, person)
      const code = await freshCode(person)
      let pending: Promise<LightMyRequestResponse> | undefined
      await db().transaction(async (tx) => {
        await lockAllUsers(tx)
        pending = change(token, { password: NEW_PASSWORD, code })
        // The request has come to the row and is waiting for it.
        for (let tries = 0; tries < 100; tries++) {
          const waiting = await testDb.pool.query(
            'select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database where not l.granted and d.datname = current_database()',
          )
          if (waiting.rows[0].n > 0) break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        await resetAccessInTransaction(tx, person.id, { createdBy: admin.id, publicUrl: PUBLIC_URL })
      })
      const answer = await pending!
      expect(answer.statusCode, answer.body).toBe(410)
      const row = await userRow(person)
      expect({ hash: row.passwordHash, app: row.totpEnabled, step: row.totpLastStep }).toEqual({ hash: null, app: false, step: null })
      expect(await sessionsOf(person)).toHaveLength(0)
    })
  })

  describe('at the same time', () => {
    it('lets the right code through once when two requests bring it together', async () => {
      const person = await register('yuri')
      const { token } = await issued(admin, person)
      const code = await freshCode(person)
      const answers = await Promise.all([change(token, { password: NEW_PASSWORD, code }), change(token, { password: 'a second passphrase', code })])
      expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 410])
      expect(await sessionsOf(person)).toHaveLength(1)
      expect(await journalFor(person, 'password_changed_by_link')).toHaveLength(1)
    })

    it('stops at five however many wrong codes come at once', async () => {
      const person = await register('zoya')
      const { token } = await issued(admin, person)
      const guesses = Array.from({ length: 12 }, () => change(token, { password: NEW_PASSWORD, code: wrongCode(person.secret) }))
      const statuses = (await Promise.all(guesses)).map((answer) => answer.statusCode)
      expect(statuses.filter((status) => status === 400)).toHaveLength(PASSWORD_LINK_MAX_FAILURES - 1)
      expect(statuses.filter((status) => status === 410)).toHaveLength(12 - (PASSWORD_LINK_MAX_FAILURES - 1))
      expect(await failuresOf(person)).toBe(PASSWORD_LINK_MAX_FAILURES)
      expect(await db().select().from(loginAttempts).where(eq(loginAttempts.login, 'zoya'))).toHaveLength(PASSWORD_LINK_MAX_FAILURES)
      expect((await change(token, { password: NEW_PASSWORD, code: await freshCode(person) })).statusCode).toBe(410)
    })
  })

  describe('one transaction', () => {
    it('leaves nothing half done when the journal cannot take its entry: the password, the code, the link and the sessions are as they were', async () => {
      const person = await register('anton')
      const { token } = await issued(admin, person)
      const before = await userRow(person)
      const kept = await keepsakes(person)
      const code = await freshCode(person)
      await db().execute(sql`ALTER TABLE admin_journal ADD CONSTRAINT refuses_password_change CHECK (action <> 'password_changed_by_link') NOT VALID`)
      try {
        const failed = await change(token, { password: NEW_PASSWORD, code })
        expect(failed.statusCode).toBe(500)
      } finally {
        await db().execute(sql`ALTER TABLE admin_journal DROP CONSTRAINT refuses_password_change`)
      }
      const row = await userRow(person)
      expect(row.passwordHash).toBe(before.passwordHash)
      expect(row.totpLastStep, 'the code was not spent').toBeNull()
      expect(await keepsakes(person)).toEqual(kept)
      expect(await linkRow(person)).toMatchObject({ usedAt: null, failures: 0 })
      expect((await call('GET', '/api/auth/me', person.session)).statusCode, 'the old session still works').toBe(200)
      expect(await journalFor(person, 'password_changed_by_link')).toHaveLength(0)
      // The same link and the same code go through once the journal is back.
      expect((await change(token, { password: NEW_PASSWORD, code })).statusCode).toBe(200)
    })

    it('takes only the two kinds of link', async () => {
      const person = await register('cyril')
      const insert = (kind: string) =>
        db().execute(sql`insert into invites (user_id, token_hash, expires_at, kind) values (${person.id}, ${`h-${kind}`}, now() + interval '1 day', ${kind})`)
      expect(await pgCode(insert('other'))).toBe('23514')
      await insert('password')
      const [row] = await db().select().from(invites).where(eq(invites.tokenHash, 'h-password'))
      expect(row).toMatchObject({ kind: 'password', failures: 0 })
      const [plain] = await db().select().from(invites).where(and(eq(invites.userId, owner.id), eq(invites.kind, 'invite')))
      expect(plain).toMatchObject({ kind: 'invite', failures: 0 })
    })
  })

  describe('from the server console', () => {
    it('gives the owner a link, which nobody can give from the card, and the owner’s everything else stays', async () => {
      const kept = await keepsakes(owner)
      const issuedLink = await createPasswordLinkForLogin(db(), ' Owner ', PUBLIC_URL)
      expect(issuedLink?.user.id).toBe(owner.id)
      const token = issuedLink!.link.inviteUrl.slice(`${PUBLIC_URL}/password/`.length)
      expect(await linkRows(owner)).toMatchObject([{ kind: 'password', createdBy: null }])
      expect((await open(token)).json()).toMatchObject({ login: 'owner' })

      const done = await change(token, { password: NEW_PASSWORD, code: await freshCode(owner) })
      expect(done.statusCode, done.body).toBe(200)
      expect(done.json<MeResponse>().me).toMatchObject({ id: owner.id, role: 'owner' })
      expect(await keepsakes(owner)).toEqual(kept)
      // The owner’s old session is gone, the new one works; give the other tests the new one.
      expect((await call('GET', '/api/auth/me', owner.session)).statusCode).toBe(401)
      owner.session = cookieOf(done)!.value
      expect((await call('GET', '/api/auth/me', owner.session)).statusCode).toBe(200)
    })

    it('does not give one to a login that does not exist, to a blocked account, or to one with no password and code yet', async () => {
      expect(await createPasswordLinkForLogin(db(), 'nobody.at.all', PUBLIC_URL)).toBeUndefined()
      const created = await createUserWithInvite(db(), { login: 'unfinished', firstName: 'Нов', lastName: 'Ичок' }, { createdBy: null, publicUrl: PUBLIC_URL })
      await expect(createPasswordLinkForLogin(db(), 'unfinished', PUBLIC_URL)).rejects.toMatchObject({ status: 409 })
      const person = await register('dmitri')
      await call('POST', `/api/users/${person.id}/disable`, admin.session)
      await expect(createPasswordLinkForLogin(db(), 'dmitri', PUBLIC_URL)).rejects.toMatchObject({ status: 409 })
      for (const id of [created.user.id, person.id]) expect(await db().select().from(invites).where(and(eq(invites.userId, id), eq(invites.kind, 'password')))).toHaveLength(0)
    })

    it('replaces the link an administrator gave', async () => {
      const person = await register('elena')
      const fromCard = await issued(admin, person)
      const fromConsole = await createPasswordLinkForLogin(db(), 'elena', PUBLIC_URL)
      expect((await open(fromCard.token)).statusCode).toBe(410)
      expect((await open(fromConsole!.link.inviteUrl.slice(`${PUBLIC_URL}/password/`.length))).statusCode).toBe(200)
    })
  })

  describe('the first entry', () => {
    it('offers the welcome to someone who changes the password before they ever signed in, with the tours on', async () => {
      const touring = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: KEY_BASE64, PUBLIC_URL, HELP_TOURS: '1' }), { db: db() })
      await touring.ready()
      try {
        const person = await register('felix')
        const { token } = await issued(admin, person)
        await db().update(users).set({ lastLoginAt: null }).where(eq(users.id, person.id))
        const done = await touring.inject({ method: 'POST', url: `/api/auth/password/${token}`, payload: { password: NEW_PASSWORD, code: await freshCode(person) } })
        expect(done.statusCode, done.body).toBe(200)
        expect(await db().select().from(userOnboarding).where(eq(userOnboarding.userId, person.id))).toMatchObject([{ status: 'offered' }])

        // Someone who has signed in before gets no welcome from this.
        const old = await register('gina')
        const oldLink = await issued(admin, old)
        const again = await touring.inject({ method: 'POST', url: `/api/auth/password/${oldLink.token}`, payload: { password: NEW_PASSWORD, code: await freshCode(old) } })
        expect(again.statusCode, again.body).toBe(200)
        expect(await db().select().from(userOnboarding).where(eq(userOnboarding.userId, old.id))).toHaveLength(0)
      } finally {
        await touring.close()
      }
    })
  })
})
