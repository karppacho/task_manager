import { createHash, randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken, totpCode, verifyPassword } from '../../auth'
import { loadConfig } from '../../config'
import {
  mcpKeys,
  oauthCodes,
  oauthRequests,
  oauthTokens,
  pushSubscriptions,
  sessions,
  telegramLinkCodes,
  telegramLinks,
  users,
} from '../../db/schema'
import { ApiHttpError } from '../../http/errors'
import { SESSION_COOKIE } from '../../http/session'
import { issueCode } from '../../mcp/oauth-routes'
import { authenticateAccessToken, CLI_CLIENT_ID, consoleClient, issueConsoleToken, issueTokens } from '../../mcp/oauth-store'
import { createCompany, type Company } from '../../test/company'
import { holdLock, observed, stillWaiting, waitForLockWaiters } from '../../test/races'
import { grantPerson, makeOffice, makeUnit } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createUserWithInvite } from '../auth/service'
import { createLinkCode, redeemCode } from '../telegram/link'

/**
 * The races of the security review of wave C («Долг» 10), on a real Postgres with two connections: one transaction is made to stand
 * still where the test wants it (a lock the test holds on a connection of its own, test/races.ts), the other is started behind it.
 * Nothing here leans on the luck of timing: the second is proved to be waiting before the first is let go.
 *
 * Blocking against what hands out a way in. «Отключить» takes every user row and cuts every entrance (closeAllEntrances); an
 * authorization code, an AI token, a Telegram code or link that lands between the check «the account is active» and its write must not
 * outlive the block (it would come alive with the return), and must not end in a deadlock (40P01 — a 500 for the administrator).
 * The same for the sessions (the second step of the sign-in, the other ways that write one) and for the push subscriptions.
 *
 * Inviting into a department against deleting it. The deletion takes every user row and then the department; the invitation used to take
 * the department (a reference of the new row) and then the manager’s row — the other way round, a deadlock.
 */
describe.skipIf(!TEST_DATABASE_URL)('races on a real database', { timeout: 90_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const ids = () => company.ids
  /** The account that is blocked: a leaf of the tree, nobody below to hold the block up. */
  const target = () => ids().e2

  const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
  const FORM = { 'content-type': 'application/x-www-form-urlencoded' }
  const PUBLIC_URL = 'http://localhost:5173'
  const PASSWORD = 'correct horse battery'
  const NEW_PASSWORD = 'a brand new passphrase'

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: randomBytes(32).toString('base64'), PUBLIC_URL }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  /** Everything of the account that lets a browser, an assistant or Telegram in. */
  const waysOf = async (userId: string) => ({
    sessions: (await testDb.db.select().from(sessions).where(eq(sessions.userId, userId))).length,
    pushes: (await testDb.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))).length,
    liveTokens: (await testDb.db.select().from(oauthTokens).where(eq(oauthTokens.userId, userId))).filter((token) => token.revokedAt === null).length,
    codes: (await testDb.db.select().from(oauthCodes).where(eq(oauthCodes.userId, userId))).length,
    telegram: (await testDb.db.select().from(telegramLinks).where(eq(telegramLinks.userId, userId))).length,
    telegramCodes: (await testDb.db.select().from(telegramLinkCodes).where(eq(telegramLinkCodes.userId, userId))).length,
  })
  const NO_WAYS = { sessions: 0, pushes: 0, liveTokens: 0, codes: 0, telegram: 0, telegramCodes: 0 }

  const block = (who: string = target()) => observed(company.call('adm', 'POST', `/api/users/${who}/disable`))
  const unblock = (who: string = target()) => company.call('adm', 'POST', `/api/users/${who}/unblock`)

  // Each test starts with the account working and with none of the ways the one before it left.
  beforeEach(async () => {
    expect((await unblock()).statusCode).toBe(200)
    await testDb.db.delete(sessions).where(eq(sessions.userId, target()))
    await testDb.db.delete(oauthCodes).where(eq(oauthCodes.userId, target()))
    await testDb.db.delete(oauthTokens).where(eq(oauthTokens.userId, target()))
    await testDb.db.delete(mcpKeys).where(eq(mcpKeys.userId, target()))
    await testDb.db.delete(telegramLinks).where(eq(telegramLinks.userId, target()))
    await testDb.db.delete(telegramLinkCodes).where(eq(telegramLinkCodes.userId, target()))
    await testDb.db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, target()))
  })

  async function signIn(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url')
    await testDb.db.insert(sessions).values({ userId, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000) })
    return token
  }

  /** The value of a settled promise; a rejection is thrown as it came (a deadlock, a 500), so a failure says what happened. */
  function fulfilled<T>(result: PromiseSettledResult<T>): T {
    if (result.status === 'rejected') throw result.reason
    return result.value
  }

  /**
   * Starts the real «Отключить» of `who` (the target) and holds it where it has taken every user row and marked the account but cut
   * nothing (its first cut waits for the lock of the test), starts `issue` while it stands there and proves that `issue` waits behind
   * it, then lets the block go on. Gives the answer of the block and how `issue` ended. `act` is another action that takes every user
   * row and then cuts the entrances (it too begins with the sessions): «Сбросить вход».
   */
  async function issueDuringBlock<T>(
    issue: (session: string) => Promise<T>,
    who: string = target(),
    act: () => Promise<LightMyRequestResponse> = () => block(who),
  ) {
    const session = await signIn(who)
    const gate = await holdLock(testDb, 'select id from sessions where user_id = $1 for update', [who])
    const started: Promise<unknown>[] = []
    try {
      const blocking = observed(act())
      started.push(blocking)
      await waitForLockWaiters(testDb, 1)
      const issuing = observed(issue(session))
      started.push(issuing)
      await waitForLockWaiters(testDb, 2)
      expect(await stillWaiting(issuing), 'the issue goes on while the block holds the account').toBe(true)
      await gate.release()
      const [blocked, issued] = await Promise.all([blocking, Promise.allSettled([issuing])])
      return { blocked, issued: issued[0]! }
    } finally {
      await gate.release()
      await Promise.allSettled(started)
    }
  }

  /**
   * The other order: `issue` is started first and held where it has the person and is about to write (`holdSql`: a lock of the test on
   * the table it writes), the real «Отключить» of `who` is started behind it and proved to wait, then `issue` goes on. Gives both answers.
   */
  async function blockDuringIssue<T>(holdSql: string, issue: () => Promise<T>, who: string = target()) {
    const gate = await holdLock(testDb, holdSql)
    const started: Promise<unknown>[] = []
    try {
      const issuing = observed(issue())
      started.push(issuing)
      await waitForLockWaiters(testDb, 1)
      const blocking = block(who)
      started.push(blocking)
      await waitForLockWaiters(testDb, 2)
      expect(await stillWaiting(blocking), 'the block waits for the issue that holds the person').toBe(true)
      await gate.release()
      const [issued, blocked] = await Promise.all([issuing, blocking])
      return { issued, blocked }
    } finally {
      await gate.release()
      await Promise.allSettled(started)
    }
  }

  /** Nothing of the account is alive — and nothing comes alive when it is returned. */
  async function expectNothingAlive(who: string = target()) {
    expect(await waysOf(who)).toEqual(NO_WAYS)
    expect((await unblock(who)).statusCode).toBe(200)
    expect(await waysOf(who), 'after the return').toEqual(NO_WAYS)
  }

  describe('a block against what hands out a way in', () => {
    const newVerifier = () => randomBytes(48).toString('base64url')
    const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

    /** An authorization code of the target, as the consent screen issues it, and the request that exchanges it for tokens. */
    async function newCode() {
      const client = await consoleClient(testDb.db)
      const verifier = newVerifier()
      const code = await issueCode(testDb.db, { clientId: client.id, redirectUri: REDIRECT, codeChallenge: challengeOf(verifier), scope: null }, target())
      const exchange = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: CLI_CLIENT_ID,
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString()
      return { code, exchange }
    }

    it('refuses an authorization code whose owner is being blocked — no token survives, none comes alive on the return', async () => {
      const { exchange } = await newCode()
      const { blocked, issued } = await issueDuringBlock(() => app.inject({ method: 'POST', url: '/token', headers: FORM, payload: exchange }))
      expect(blocked.statusCode, blocked.body).toBe(200)
      const response = fulfilled(issued)
      expect(response.statusCode, response.body).toBe(400)
      expect(response.json()).toMatchObject({ error: 'invalid_grant' })
      await expectNothingAlive()
    })

    it('refuses a refresh token whose owner is being blocked, and issues no new pair', async () => {
      const client = await consoleClient(testDb.db)
      const tokens = await issueTokens(testDb.db, { clientRowId: client.id, userId: target(), scope: null })
      const refresh = new URLSearchParams({ grant_type: 'refresh_token', client_id: CLI_CLIENT_ID, refresh_token: tokens.refreshToken! }).toString()
      const { blocked, issued } = await issueDuringBlock(() => app.inject({ method: 'POST', url: '/token', headers: FORM, payload: refresh }))
      expect(blocked.statusCode, blocked.body).toBe(200)
      const response = fulfilled(issued)
      expect(response.statusCode, response.body).toBe(400)
      expect(response.json()).toMatchObject({ error: 'invalid_grant' })
      await expectNothingAlive()
      expect(await authenticateAccessToken(testDb.db, tokens.accessToken)).toBeNull()
    })

    it('refuses the consent of someone being blocked: no code is issued and the request stays open', async () => {
      const client = await consoleClient(testDb.db)
      const [pending] = await testDb.db
        .insert(oauthRequests)
        .values({ clientId: client.id, redirectUri: REDIRECT, state: 'xyz', codeChallenge: challengeOf(newVerifier()), expiresAt: new Date(Date.now() + 600_000) })
        .returning({ id: oauthRequests.id })
      const { blocked, issued } = await issueDuringBlock((session) =>
        app.inject({ method: 'POST', url: `/api/oauth/requests/${pending!.id}/decision`, cookies: { tm_session: session }, payload: { approve: true } }),
      )
      expect(blocked.statusCode, blocked.body).toBe(200)
      const response = fulfilled(issued)
      expect(response.statusCode, response.body).toBe(401)
      expect((await testDb.db.select().from(oauthRequests).where(eq(oauthRequests.id, pending!.id)))[0]!.decidedAt, 'the claim is rolled back').toBeNull()
      await expectNothingAlive()
    })

    it('issues no console token (npm run mcp:token) to someone being blocked', async () => {
      const { blocked, issued } = await issueDuringBlock(() => issueConsoleToken(testDb.db, 'e2'))
      expect(blocked.statusCode, blocked.body).toBe(200)
      expect(fulfilled(issued)).toBeUndefined()
      await expectNothingAlive()
    })

    it('gives no Telegram code to someone being blocked', async () => {
      const { blocked, issued } = await issueDuringBlock(() => createLinkCode(testDb.db, target()))
      expect(blocked.statusCode, blocked.body).toBe(200)
      expect(issued.status).toBe('rejected')
      expect((issued as PromiseRejectedResult).reason).toBeInstanceOf(ApiHttpError)
      expect((issued as PromiseRejectedResult).reason).toMatchObject({ status: 401 })
      await expectNothingAlive()
    })

    it('links no chat to someone being blocked, and spends no code for it', async () => {
      const { code } = await createLinkCode(testDb.db, target())
      const { blocked, issued } = await issueDuringBlock(() => redeemCode(testDb.db, code, 555_001))
      expect(blocked.statusCode, blocked.body).toBe(200)
      expect(fulfilled(issued)).toBeNull()
      await expectNothingAlive()
    })

    it('lets a code exchange that began first finish, and the block cuts the tokens it issued', async () => {
      const { code, exchange } = await newCode()
      // The exchange holds the person (shared) and waits for the row of the code, which the test holds.
      const gate = await holdLock(testDb, 'select id from oauth_codes where code_hash = $1 for update', [hashToken(code)])
      const started: Promise<unknown>[] = []
      try {
        const exchanging = observed(app.inject({ method: 'POST', url: '/token', headers: FORM, payload: exchange }))
        started.push(exchanging)
        await waitForLockWaiters(testDb, 1)
        const blocking = block()
        started.push(blocking)
        await waitForLockWaiters(testDb, 2)
        expect(await stillWaiting(blocking), 'the block waits for the exchange that holds the person').toBe(true)
        await gate.release()
        const [exchanged, blocked] = await Promise.all([exchanging, blocking])
        expect(exchanged.statusCode, exchanged.body).toBe(200)
        expect(blocked.statusCode, blocked.body).toBe(200)
        await expectNothingAlive()
        expect(await authenticateAccessToken(testDb.db, exchanged.json<{ access_token: string }>().access_token)).toBeNull()
      } finally {
        await gate.release()
        await Promise.allSettled(started)
      }
    })

    it('lets a Telegram code that began first be written, and the block cuts it', async () => {
      await createLinkCode(testDb.db, target())
      // The new code replaces the old one: it holds the person (shared) and waits for the old code’s row, which the test holds.
      const gate = await holdLock(testDb, 'select code_hash from telegram_link_codes where user_id = $1 for update', [target()])
      const started: Promise<unknown>[] = []
      try {
        const linking = observed(createLinkCode(testDb.db, target()))
        started.push(linking)
        await waitForLockWaiters(testDb, 1)
        const blocking = block()
        started.push(blocking)
        await waitForLockWaiters(testDb, 2)
        await gate.release()
        const [{ code }, blocked] = await Promise.all([linking, blocking])
        expect(code).toBeTruthy()
        expect(blocked.statusCode, blocked.body).toBe(200)
        await expectNothingAlive()
      } finally {
        await gate.release()
        await Promise.allSettled(started)
      }
    })
  })

  describe('a block against what writes a session or a push subscription', () => {
    interface Registered {
      id: string
      login: string
      secret: string
      recoveryCodes: string[]
    }

    const inviteToken = (inviteUrl: string) => inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)

    /** Someone who registers the real way (the invitation, the code from the app), so the password, the secret and the recovery codes are real. */
    async function register(login: string): Promise<Registered> {
      const created = await createUserWithInvite(
        testDb.db,
        { login, firstName: 'Имя', lastName: login, managerId: ids().m1 },
        { createdBy: null, publicUrl: PUBLIC_URL },
      )
      const token = inviteToken(created.inviteUrl)
      const secret = (await app.inject({ method: 'GET', url: `/api/invites/${token}` })).json<{ totpSecret: string }>().totpSecret
      const accepted = await app.inject({
        method: 'POST',
        url: `/api/invites/${token}/accept`,
        payload: { password: PASSWORD, code: totpCode(secret, Date.now()), jobTitle: 'Сотрудник' },
      })
      expect(accepted.statusCode, accepted.body).toBe(200)
      return { id: created.user.id, login, secret, recoveryCodes: accepted.json<{ recoveryCodes: string[] }>().recoveryCodes }
    }

    /** A code from the app that the server has not seen yet (the step of the last one used is forgotten, as if time had moved on). */
    async function freshCode(who: Registered): Promise<string> {
      await testDb.db.update(users).set({ totpLastStep: null }).where(eq(users.id, who.id))
      return totpCode(who.secret, Date.now())
    }

    /** The first step of the sign-in, done for real (the password): the challenge that the second step takes. */
    async function challengeOf(who: Registered): Promise<string> {
      const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: who.login, password: PASSWORD } })
      expect(response.statusCode, response.body).toBe(200)
      return response.json<{ challenge: string }>().challenge
    }

    const verify = (payload: object) => app.inject({ method: 'POST', url: '/api/auth/verify', payload })
    const sessionOf = (response: LightMyRequestResponse) => response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)?.value

    describe('the second step of a sign-in (POST /api/auth/verify)', () => {
      let signer: Registered

      beforeAll(async () => {
        signer = await register('signer.race')
      })

      // Each test starts with the account working and without a session.
      beforeEach(async () => {
        expect((await unblock(signer.id)).statusCode).toBe(200)
        await testDb.db.delete(sessions).where(eq(sessions.userId, signer.id))
      })

      const secondStep = async (kind: 'app' | 'recovery') =>
        kind === 'app' ? { code: await freshCode(signer) } : { recoveryCode: signer.recoveryCodes.shift()! }

      it.each(['app', 'recovery'] as const)(
        'gives no session to someone being blocked (%s): the second step is refused, nothing comes alive on the return',
        async (kind) => {
          const challenge = await challengeOf(signer)
          const second = await secondStep(kind)
          const { blocked, issued } = await issueDuringBlock(() => verify({ challenge, ...second }), signer.id)
          expect(blocked.statusCode, blocked.body).toBe(200)
          const response = fulfilled(issued)
          expect(response.statusCode, response.body).toBe(401)
          expect(response.json()).toMatchObject({ error: 'challenge_expired' })
          expect(sessionOf(response), 'no cookie is set').toBeUndefined()
          await expectNothingAlive(signer.id)
        },
      )

      it('lets a sign-in that began first finish, and the block cuts the session it gave', async () => {
        const challenge = await challengeOf(signer)
        const second = await secondStep('recovery')
        // The sign-in has the person’s row and stands at the write of the session (the table is held by the test).
        const { issued, blocked } = await blockDuringIssue('lock table sessions in share mode', () => verify({ challenge, ...second }), signer.id)
        expect(issued.statusCode, issued.body).toBe(200)
        const given = sessionOf(issued)
        expect(given, 'the sign-in was given its session').toBeTruthy()
        expect(blocked.statusCode, blocked.body).toBe(200)
        await expectNothingAlive(signer.id)
        expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: given! } })).statusCode).toBe(401)
      })

      it('lets two sign-ins of one person at once both through, one after the other — no deadlock', async () => {
        const challenges = [await challengeOf(signer), await challengeOf(signer)]
        const seconds = [await secondStep('recovery'), await secondStep('recovery')]
        // The test holds the person’s row FOR SHARE: both sign-ins come to their write of it and stand there together.
        const gate = await holdLock(testDb, 'select id from users where id = $1 for share', [signer.id])
        const started: Promise<unknown>[] = []
        try {
          const signIns = challenges.map((challenge, n) => observed(verify({ challenge, ...seconds[n] })))
          started.push(...signIns)
          await waitForLockWaiters(testDb, 2)
          expect(await stillWaiting(Promise.all(signIns)), 'both wait for the person’s row').toBe(true)
          await gate.release()
          const answers = await Promise.all(signIns)
          expect(answers.map((answer) => answer.statusCode), answers.map((answer) => answer.body).join(' ')).toEqual([200, 200])
        } finally {
          await gate.release()
          await Promise.allSettled(started)
        }
        expect((await waysOf(signer.id)).sessions).toBe(2)
      })

      it('gives no session to someone whose sign-in was reset meanwhile («Сбросить вход»): the challenge is for the password it was made for', async () => {
        // Their own person: the reset takes the password and the code away for good.
        const person = await register('reset.race')
        const challenge = await challengeOf(person)
        const code = await freshCode(person)
        const reset = () => observed(company.call('adm', 'POST', `/api/users/${person.id}/invite`))
        const { blocked: reissued, issued } = await issueDuringBlock(() => verify({ challenge, code }), person.id, reset)
        expect(reissued.statusCode, reissued.body).toBe(200)
        const response = fulfilled(issued)
        expect(response.statusCode, response.body).toBe(401)
        expect(response.json()).toMatchObject({ error: 'challenge_expired' })
        expect(sessionOf(response), 'no cookie is set').toBeUndefined()
        await expectNothingAlive(person.id)
      })

      it('gives no session to someone whose password was changed by the link meanwhile («Новый пароль»): the sign-ins of the old one are all closed', async () => {
        const person = await register('newpass.race')
        const link = await company.call('adm', 'POST', `/api/users/${person.id}/password-link`)
        expect(link.statusCode, link.body).toBe(200)
        const linkToken = link.json<{ inviteUrl: string }>().inviteUrl.slice(`${PUBLIC_URL}/password/`.length)
        const challenge = await challengeOf(person)
        const recoveryCode = person.recoveryCodes.shift()!
        const code = await freshCode(person)
        const change = () => observed(app.inject({ method: 'POST', url: `/api/auth/password/${linkToken}`, payload: { password: NEW_PASSWORD, code } }))
        const { blocked: changed, issued } = await issueDuringBlock(() => verify({ challenge, recoveryCode }), person.id, change)
        expect(changed.statusCode, changed.body).toBe(200)
        const response = fulfilled(issued)
        expect(response.statusCode, response.body).toBe(401)
        expect(response.json()).toMatchObject({ error: 'challenge_expired' })
        expect(sessionOf(response), 'no cookie is set').toBeUndefined()
        // Only the session that the new password gave.
        expect((await waysOf(person.id)).sessions).toBe(1)
      })
    })

    describe('a push subscription (POST /api/push/subscriptions)', () => {
      const subscribe = (session: string) =>
        app.inject({
          method: 'POST',
          url: '/api/push/subscriptions',
          cookies: { [SESSION_COOKIE]: session },
          payload: { endpoint: 'https://fcm.googleapis.com/fcm/send/race-1', keys: { p256dh: 'p256dh-1', auth: 'auth-1' } },
        })

      it('writes no subscription for someone being blocked: 401, nothing comes alive on the return', async () => {
        const { blocked, issued } = await issueDuringBlock(subscribe)
        expect(blocked.statusCode, blocked.body).toBe(200)
        const response = fulfilled(issued)
        expect(response.statusCode, response.body).toBe(401)
        expect(response.json()).toMatchObject({ error: 'unauthorized' })
        await expectNothingAlive()
      })

      it('lets a subscription that began first be written, and the block cuts it', async () => {
        const session = await signIn(target())
        // The subscription has the person’s row and stands at the write (the table is held by the test).
        const { issued, blocked } = await blockDuringIssue('lock table push_subscriptions in share mode', () => subscribe(session))
        expect(issued.statusCode, issued.body).toBe(204)
        expect(blocked.statusCode, blocked.body).toBe(200)
        await expectNothingAlive()
      })
    })

    // The other two places that write a session. Both are in one transaction with the person’s row: an invitation accepted by someone
    // being blocked finds the block there and writes nothing; so does a new password set by the link.
    describe('the other ways to a session', () => {
      it('finishes no invitation of someone being blocked: 410, no session, no password, no deadlock', async () => {
        const created = await createUserWithInvite(
          testDb.db,
          { login: 'invitee.race', firstName: 'Имя', lastName: 'Приглашённый', managerId: ids().m1 },
          { createdBy: null, publicUrl: PUBLIC_URL },
        )
        const token = inviteToken(created.inviteUrl)
        const secret = (await app.inject({ method: 'GET', url: `/api/invites/${token}` })).json<{ totpSecret: string }>().totpSecret
        const accept = () =>
          app.inject({
            method: 'POST',
            url: `/api/invites/${token}/accept`,
            payload: { password: PASSWORD, code: totpCode(secret, Date.now()), jobTitle: 'Сотрудник' },
          })
        const { blocked, issued } = await issueDuringBlock(accept, created.user.id)
        expect(blocked.statusCode, blocked.body).toBe(200)
        const response = fulfilled(issued)
        expect(response.statusCode, response.body).toBe(410)
        expect(sessionOf(response), 'no cookie is set').toBeUndefined()
        await expectNothingAlive(created.user.id)
        const [row] = await testDb.db.select().from(users).where(eq(users.id, created.user.id))
        expect(row, 'nothing of the registration was written').toMatchObject({ passwordHash: null, totpEnabled: false, lastLoginAt: null })
      })

      it('lets invitation acceptance that began first commit, then the block cuts its issued session', async () => {
        const created = await createUserWithInvite(
          testDb.db,
          { login: 'invitee.first.race', firstName: 'Имя', lastName: 'Приглашённый', managerId: ids().m1 },
          { createdBy: null, publicUrl: PUBLIC_URL },
        )
        const token = inviteToken(created.inviteUrl)
        const secret = (await app.inject({ method: 'GET', url: `/api/invites/${token}` })).json<{ totpSecret: string }>().totpSecret
        const accept = () => app.inject({
          method: 'POST', url: `/api/invites/${token}/accept`,
          payload: { password: PASSWORD, code: totpCode(secret, Date.now()), jobTitle: 'Сотрудник' },
        })
        const { issued, blocked } = await blockDuringIssue('lock table sessions in share mode', accept, created.user.id)
        expect(issued.statusCode, issued.body).toBe(200)
        const given = sessionOf(issued)
        expect(given, 'registration issued its cookie before the block').toBeTruthy()
        expect(blocked.statusCode, blocked.body).toBe(200)
        const [registered] = await testDb.db.select().from(users).where(eq(users.id, created.user.id))
        expect(registered).toMatchObject({ totpEnabled: true, lastLoginAt: expect.any(Date), disabledAt: expect.any(Date) })
        expect(await verifyPassword(registered!.passwordHash!, PASSWORD)).toBe(true)
        const me = () => app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: given! } })
        expect((await me()).statusCode, 'the issued cookie is cut while blocked').toBe(401)
        await expectNothingAlive(created.user.id)
        expect((await me()).statusCode, 'unblocking does not revive the issued cookie').toBe(401)
      })

      it('sets no new password for someone being blocked: 410, the code is not spent, no session', async () => {
        const person = await register('forgetful.race')
        const link = await company.call('adm', 'POST', `/api/users/${person.id}/password-link`)
        expect(link.statusCode, link.body).toBe(200)
        const linkToken = link.json<{ inviteUrl: string }>().inviteUrl.slice(`${PUBLIC_URL}/password/`.length)
        const code = await freshCode(person)
        const [before] = await testDb.db.select().from(users).where(eq(users.id, person.id))
        const change = () => app.inject({ method: 'POST', url: `/api/auth/password/${linkToken}`, payload: { password: NEW_PASSWORD, code } })
        const { blocked, issued } = await issueDuringBlock(change, person.id)
        expect(blocked.statusCode, blocked.body).toBe(200)
        const response = fulfilled(issued)
        expect(response.statusCode, response.body).toBe(410)
        expect(sessionOf(response), 'no cookie is set').toBeUndefined()
        await expectNothingAlive(person.id)
        const [after] = await testDb.db.select().from(users).where(eq(users.id, person.id))
        expect(after!.passwordHash, 'the password is as it was').toBe(before!.passwordHash)
        expect(after!.totpLastStep, 'the code is not spent').toBeNull()
      })

      it('lets password-link acceptance that began first commit, then the block cuts its issued session', async () => {
        const person = await register('password.first.race')
        const link = await company.call('adm', 'POST', `/api/users/${person.id}/password-link`)
        expect(link.statusCode, link.body).toBe(200)
        const linkToken = link.json<{ inviteUrl: string }>().inviteUrl.slice(`${PUBLIC_URL}/password/`.length)
        const code = await freshCode(person)
        const [before] = await testDb.db.select().from(users).where(eq(users.id, person.id))
        const change = () => app.inject({ method: 'POST', url: `/api/auth/password/${linkToken}`, payload: { password: NEW_PASSWORD, code } })
        const { issued, blocked } = await blockDuringIssue('lock table sessions in share mode', change, person.id)
        expect(issued.statusCode, issued.body).toBe(200)
        const given = sessionOf(issued)
        expect(given, 'the changed password issued its cookie before the block').toBeTruthy()
        expect(blocked.statusCode, blocked.body).toBe(200)
        const [changed] = await testDb.db.select().from(users).where(eq(users.id, person.id))
        expect(changed).toMatchObject({ totpEnabled: true, totpSecretEnc: before!.totpSecretEnc, disabledAt: expect.any(Date) })
        expect(changed!.passwordHash).not.toBe(before!.passwordHash)
        expect(await verifyPassword(changed!.passwordHash!, NEW_PASSWORD)).toBe(true)
        expect(await verifyPassword(changed!.passwordHash!, PASSWORD)).toBe(false)
        expect(changed!.totpLastStep, 'the successful change consumed its code').not.toBeNull()
        const me = () => app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: given! } })
        expect((await me()).statusCode, 'the issued cookie is cut while blocked').toBe(401)
        await expectNothingAlive(person.id)
        expect((await me()).statusCode, 'unblocking does not revive the issued cookie').toBe(401)
      })
    })
  })

  describe('an invitation by someone being blocked (review R1)', () => {
    it('gives no newcomer under the blocked inviter: the rules are asked again under the locks', async () => {
      // Right 1 without people under them: the newcomer would go under the inviter.
      await grantPerson(testDb.db, target(), { invite: true })
      try {
        const login = `under.blocked.${randomBytes(3).toString('hex')}`
        const { blocked, issued } = await issueDuringBlock((session) =>
          app.inject({
            method: 'POST',
            url: '/api/users',
            cookies: { [SESSION_COOKIE]: session },
            payload: { login, firstName: 'Нов', lastName: 'Ичок' },
          }),
        )
        expect(blocked.statusCode, blocked.body).toBe(200)
        expect(fulfilled(issued).statusCode, fulfilled(issued).body).toBe(401)
        expect(await testDb.db.select({ id: users.id }).from(users).where(eq(users.login, login))).toEqual([])
      } finally {
        await grantPerson(testDb.db, target(), {})
      }
    })
  })

  describe('an invitation against the deletion of its department or office', () => {
    for (const kind of ['unit', 'office'] as const) {
      const table = kind === 'unit' ? 'units' : 'offices'
      const field = kind === 'unit' ? 'unitId' : 'officeId'

      it(`answers an invitation into a ${kind} that is being deleted with 400 «такого нет», not with a deadlock`, async () => {
        const placeId = kind === 'unit' ? await makeUnit(testDb.db, 'Временный отдел') : await makeOffice(testDb.db, 'Временный офис')
        const login = `late.${kind}`
        // The deletion takes every user row and then waits for the place, which the test holds.
        const gate = await holdLock(testDb, `select id from ${table} where id = $1 for share`, [placeId])
        const started: Promise<unknown>[] = []
        try {
          const deleting = observed(company.call('adm', 'DELETE', `/api/${table}/${placeId}`, { confirmPeople: 0 }))
          started.push(deleting)
          await waitForLockWaiters(testDb, 1)
          const inviting = observed(
            company.call('adm', 'POST', '/api/users', { login, firstName: 'Поздний', lastName: 'Найм', managerId: ids().m2, [field]: placeId }),
          )
          started.push(inviting)
          await waitForLockWaiters(testDb, 2)
          expect(await stillWaiting(inviting), 'the invitation waits for the deletion').toBe(true)
          await gate.release()
          const [deleted, invited] = await Promise.all([deleting, inviting])
          expect(deleted.statusCode, deleted.body).toBe(204)
          expect(invited.statusCode, invited.body).toBe(400)
          expect(invited.json()).toMatchObject({ error: 'validation', message: kind === 'unit' ? 'Такого отдела нет' : 'Такого офиса нет' })
          expect(await testDb.db.select().from(users).where(eq(users.login, login)), 'nobody is created').toHaveLength(0)
        } finally {
          await gate.release()
          await Promise.allSettled(started)
        }
      })
    }

    it('lets an invitation that began first finish; the deletion then counts the invitee and asks again', async () => {
      const unitId = await makeUnit(testDb.db, 'Отдел с новичком')
      // The invitation locks every user row FOR UPDATE: it waits for the share lock the test holds on one of them.
      const gate = await holdLock(testDb, 'select id from users where id = $1 for share', [ids().d1])
      const started: Promise<unknown>[] = []
      try {
        const inviting = observed(
          company.call('adm', 'POST', '/api/users', { login: 'first.hire', firstName: 'Первый', lastName: 'Найм', managerId: ids().m2, unitId }),
        )
        started.push(inviting)
        await waitForLockWaiters(testDb, 1)
        const deleting = observed(company.call('adm', 'DELETE', `/api/units/${unitId}`, { confirmPeople: 0 }))
        started.push(deleting)
        await waitForLockWaiters(testDb, 2)
        await gate.release()
        const [invited, deleted] = await Promise.all([inviting, deleting])
        expect(invited.statusCode, invited.body).toBe(201)
        // The deletion came after the invitation: it finds one person where the confirmation said none.
        expect(deleted.statusCode, deleted.body).toBe(409)
        expect(deleted.json()).toMatchObject({ error: 'confirm_required', details: { people: 1 } })
      } finally {
        await gate.release()
        await Promise.allSettled(started)
      }
    })
  })
})
