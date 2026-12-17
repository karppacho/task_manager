import { randomBytes } from 'node:crypto'
import type { OnboardingDto } from '@task-manager/shared/model'
import { eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { totpCode } from '../../auth'
import { loadConfig } from '../../config'
import { loginAttempts, sessions, userOnboarding, users } from '../../db/schema'
import { SESSION_COOKIE } from '../../http/session'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createOwner, createUserWithInvite, resetOwner } from '../auth/service'
import { offerToAll } from './service'

const KEY_BASE64 = randomBytes(32).toString('base64')
const PUBLIC_URL = 'http://localhost:5173'
const PASSWORD = 'correct horse battery'

describe.skipIf(!TEST_DATABASE_URL)('the first-entry overview (real Postgres)', { timeout: 30_000 }, () => {
  let testDb: TestDb
  /** The same database behind a server with the tours on and one with them off. */
  let on: FastifyInstance
  let off: FastifyInstance

  beforeAll(async () => {
    testDb = await createTestDb()
    const config = { NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: KEY_BASE64, PUBLIC_URL }
    on = buildApp(loadConfig({ ...config, HELP_TOURS: '1' }), { db: testDb.db })
    off = buildApp(loadConfig(config), { db: testDb.db })
    await Promise.all([on.ready(), off.ready()])
  }, 60_000)

  afterAll(async () => {
    await Promise.all([on?.close(), off?.close()])
    await testDb?.drop()
  }, 60_000)

  beforeEach(async () => {
    await testDb.db.delete(loginAttempts)
  })

  const sessionFrom = (response: LightMyRequestResponse) => response.cookies.find((c) => c.name === SESSION_COOKIE)!.value
  const token = (inviteUrl: string) => inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)

  /** Registers by the invite on `app`: the very first entry. Returns the session and the 2FA secret. */
  async function register(app: FastifyInstance, inviteUrl: string) {
    const info = await app.inject({ method: 'GET', url: `/api/invites/${token(inviteUrl)}` })
    expect(info.statusCode).toBe(200)
    const secret = info.json().totpSecret as string
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/invites/${token(inviteUrl)}/accept`,
      payload: { jobTitle: 'Сотрудник', password: PASSWORD, code: totpCode(secret, Date.now()) },
    })
    expect(accepted.statusCode).toBe(200)
    return { session: sessionFrom(accepted), secret }
  }

  async function newcomer(app: FastifyInstance, login: string) {
    const created = await createUserWithInvite(testDb.db, { login, firstName: 'Имя', lastName: login }, { createdBy: null, publicUrl: PUBLIC_URL })
    return { id: created.user.id, login, ...(await register(app, created.inviteUrl)) }
  }

  const read = async (app: FastifyInstance, session: string) => {
    const response = await app.inject({ method: 'GET', url: '/api/me/onboarding', cookies: { [SESSION_COOKIE]: session } })
    expect(response.statusCode).toBe(200)
    return response.json<OnboardingDto>()
  }
  const act = (session: string, payload: object) =>
    on.inject({ method: 'PATCH', url: '/api/me/onboarding', cookies: { [SESSION_COOKIE]: session }, payload })

  it('offers it to a newcomer who registers while the tours are on, the owner too', async () => {
    const owner = await createOwner(testDb.db, { login: 'owner', firstName: 'Ольга', lastName: 'Собственник' }, PUBLIC_URL)
    const { session } = await register(on, owner.inviteUrl)
    expect(await read(on, session)).toEqual({ status: 'offered', stepId: null, offer: true })
    const worker = await newcomer(on, 'worker')
    expect(await read(on, worker.session)).toEqual({ status: 'offered', stepId: null, offer: true })
    // A server with the tours off does not show the welcome, though the offer stays for when they are on.
    expect(await read(off, worker.session)).toEqual({ status: 'offered', stepId: null, offer: false })
  })

  it('offers nothing to someone who registered while the tours were off: they worked before', async () => {
    const early = await newcomer(off, 'early')
    expect(await read(on, early.session)).toEqual({ status: 'none', stepId: null, offer: false })
  })

  it('does not offer it again at a later sign-in or after a login reset of someone who has signed in', async () => {
    const regular = await newcomer(on, 'regular')
    expect((await act(regular.session, { action: 'skip' })).json()).toMatchObject({ status: 'skipped', offer: false })
    const password = await on.inject({ method: 'POST', url: '/api/auth/login', payload: { login: 'regular', password: PASSWORD } })
    const verified = await on.inject({
      method: 'POST',
      url: '/api/auth/verify',
      payload: { challenge: password.json().challenge, code: totpCode(regular.secret, Date.now() + 30_000) },
    })
    expect(verified.statusCode).toBe(200)
    expect(await read(on, sessionFrom(verified))).toMatchObject({ status: 'skipped', offer: false })

    // The owner signed in before (first test); without their row, the reset's fresh invite is still not a first entry.
    await testDb.db.delete(userOnboarding)
    const reset = await resetOwner(testDb.db, PUBLIC_URL)
    const again = await register(on, reset!.link.inviteUrl)
    expect(await read(on, again.session)).toEqual({ status: 'none', stepId: null, offer: false })
  })

  /** Both steps of the sign-in. A code the server has not seen yet: the step of the last one used is forgotten, as if time had moved on. */
  async function signIn(app: FastifyInstance, person: { id: string; login: string; secret: string }) {
    await testDb.db.update(users).set({ totpLastStep: null }).where(eq(users.id, person.id))
    const password = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { login: person.login, password: PASSWORD } })
    return app.inject({
      method: 'POST',
      url: '/api/auth/verify',
      payload: { challenge: password.json().challenge, code: totpCode(person.secret, Date.now()) },
    })
  }
  const lastLoginOf = async (person: { id: string }) => (await testDb.db.select().from(users).where(eq(users.id, person.id)))[0]!.lastLoginAt

  it('offers it at the sign-in with a code when that is the very first entry: an account that was given a password without an invite', async () => {
    // Registered while the tours were off (no row), then made one that has never signed in.
    const person = await newcomer(off, 'password-only')
    await testDb.db.update(users).set({ lastLoginAt: null }).where(eq(users.id, person.id))
    expect(await testDb.db.select().from(userOnboarding).where(eq(userOnboarding.userId, person.id))).toEqual([])

    const verified = await signIn(on, person)
    expect(verified.statusCode, verified.body).toBe(200)
    expect(await read(on, sessionFrom(verified))).toEqual({ status: 'offered', stepId: null, offer: true })
    expect(await lastLoginOf(person)).not.toBeNull()
  })

  it('writes nothing when the offer at the first sign-in cannot be written: no session, the entry not marked, the next sign-in is still the first', async () => {
    const person = await newcomer(off, 'offer-fails')
    await testDb.db.update(users).set({ lastLoginAt: null }).where(eq(users.id, person.id))
    const sessionsOf = async () => (await testDb.db.select().from(sessions).where(eq(sessions.userId, person.id))).length
    const before = await sessionsOf()

    await testDb.db.execute(sql`ALTER TABLE user_onboarding ADD CONSTRAINT refuses_offer CHECK (status <> 'offered') NOT VALID`)
    try {
      expect((await signIn(on, person)).statusCode).toBe(500)
    } finally {
      await testDb.db.execute(sql`ALTER TABLE user_onboarding DROP CONSTRAINT refuses_offer`)
    }
    expect(await sessionsOf(), 'no session is left').toBe(before)
    expect(await lastLoginOf(person), 'the entry is not marked').toBeNull()
    expect(await testDb.db.select().from(userOnboarding).where(eq(userOnboarding.userId, person.id))).toEqual([])

    const again = await signIn(on, person)
    expect(again.statusCode, again.body).toBe(200)
    expect(await read(on, sessionFrom(again))).toEqual({ status: 'offered', stepId: null, offer: true })
  })

  it('goes step by step, pauses where the person left and keeps the end: a late pause or a replay does not undo it', async () => {
    const person = await newcomer(on, 'walker')
    expect((await act(person.session, { action: 'start', stepId: 'tasks-overview' })).json()).toEqual({
      status: 'in_progress',
      stepId: 'tasks-overview',
      offer: false,
    })
    await act(person.session, { action: 'step', stepId: 'my-tasks' })
    expect((await act(person.session, { action: 'pause', stepId: 'search' })).json()).toEqual({ status: 'paused', stepId: 'search', offer: false })
    // «Позже» is the welcome's button: a paused overview stays paused.
    expect((await act(person.session, { action: 'defer' })).json()).toMatchObject({ status: 'paused' })
    expect((await act(person.session, { action: 'complete' })).json()).toEqual({ status: 'completed', stepId: null, offer: false })
    for (const late of [{ action: 'pause', stepId: 'help' }, { action: 'start', stepId: 'tasks-overview' }, { action: 'skip' }]) {
      expect((await act(person.session, late)).json()).toMatchObject({ status: 'completed' })
    }
  })

  it('keeps the end when two devices write at once, also for someone who had no overview row before', async () => {
    for (let i = 0; i < 5; i++) {
      // Registered while the tours were off: no row, the overview starts from «Помощь». The end and a late step come together.
      const person = await newcomer(off, `racer${i}`)
      await Promise.all([act(person.session, { action: 'complete' }), act(person.session, { action: 'step', stepId: 'search' })])
      expect(await read(on, person.session)).toMatchObject({ status: 'completed' })
    }
  })

  it('keeps the step a paused overview goes on from when it passes the way back to «Задачи»', async () => {
    const person = await newcomer(on, 'resumer')
    await act(person.session, { action: 'step', stepId: 'filters' })
    await act(person.session, { action: 'pause', stepId: 'filters' })
    // «Продолжить обзор» from «Помощь»: the menu and «Задачи» come first; the person leaves on one of them.
    await act(person.session, { action: 'step', stepId: 'to-tasks' })
    expect((await act(person.session, { action: 'pause', stepId: 'to-tasks' })).json()).toEqual({ status: 'paused', stepId: 'filters', offer: false })
  })

  it('brings the welcome back a day after «Позже», not sooner', async () => {
    const person = await newcomer(on, 'later')
    expect((await act(person.session, { action: 'defer' })).json()).toEqual({ status: 'deferred', stepId: null, offer: false })
    expect(await read(on, person.session)).toMatchObject({ offer: false })
    await testDb.db
      .update(userOnboarding)
      .set({ offerAfter: new Date(Date.now() - 1000) })
      .where(eq(userOnboarding.userId, person.id))
    expect(await read(on, person.session)).toEqual({ status: 'deferred', stepId: null, offer: true })
  })

  it('changes only the overview of the person themself', async () => {
    const one = await newcomer(on, 'one')
    const two = await newcomer(on, 'two')
    await act(one.session, { action: 'skip' })
    expect(await read(on, two.session)).toMatchObject({ status: 'offered', offer: true })
  })

  it('offers it to every active employee who has had no overview (`--all`), and leaves the others as they are', async () => {
    // The people of the tests above first: from here on only the ones made below count.
    await offerToAll(testDb.db)
    const early = await newcomer(off, 'all-early')
    const invited = await createUserWithInvite(testDb.db, { login: 'all-invited', firstName: 'Имя', lastName: 'Приглашённый' }, { createdBy: null, publicUrl: PUBLIC_URL })
    const gone = await newcomer(off, 'all-gone')
    await testDb.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, gone.id))
    const paused = await newcomer(on, 'all-paused')
    await act(paused.session, { action: 'step', stepId: 'sample-head' })
    await act(paused.session, { action: 'pause', stepId: 'sample-head' })
    const skipped = await newcomer(on, 'all-skipped')
    await act(skipped.session, { action: 'skip' })

    const before = await testDb.db.select({ id: users.id }).from(users).where(isNull(users.disabledAt))
    // The one who worked before the tours and the one who has not registered yet; not the disabled one.
    expect(await offerToAll(testDb.db)).toEqual({ offered: 2, kept: before.length - 2 })
    expect(await read(on, early.session)).toEqual({ status: 'offered', stepId: null, offer: true })
    const [row] = await testDb.db.select().from(userOnboarding).where(eq(userOnboarding.userId, invited.user.id))
    expect(row?.status).toBe('offered')
    expect(await testDb.db.select().from(userOnboarding).where(eq(userOnboarding.userId, gone.id))).toEqual([])
    expect(await read(on, paused.session)).toEqual({ status: 'paused', stepId: 'sample-head', offer: false })
    expect(await read(on, skipped.session)).toMatchObject({ status: 'skipped', offer: false })
    // Once more: nobody is left.
    expect(await offerToAll(testDb.db)).toEqual({ offered: 0, kept: before.length })
  })

  it('takes only known actions and steps, and only with a session', async () => {
    const person = await newcomer(on, 'strict')
    expect((await act(person.session, { action: 'start', stepId: 'made-up' })).statusCode).toBe(400)
    expect((await act(person.session, { action: 'finish' })).statusCode).toBe(400)
    expect((await on.inject({ method: 'GET', url: '/api/me/onboarding' })).statusCode).toBe(401)
    expect((await on.inject({ method: 'PATCH', url: '/api/me/onboarding', payload: { action: 'skip' } })).statusCode).toBe(401)
    expect(await read(on, person.session)).toMatchObject({ status: 'offered' })
  })
})
