import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, LightMyRequestResponse } from 'fastify'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { totpCode } from '../../auth'
import { loadConfig } from '../../config'
import { recoveryCodes, users } from '../../db/schema'
import { SESSION_COOKIE } from '../../http/session'
import { createCompany, type Company } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { createUserWithInvite } from './service'

const PUBLIC_URL = 'http://localhost:5173'
const PASSWORD = 'correct horse battery'
const NEW_PASSWORD = 'a different secure passphrase'
const ORIGINAL = { phone: '+7 900 111-22-33', email: 'before@example.com', birthDate: '1990-03-14' }
const UPDATED = { phone: '+7 900 444-55-66', email: 'after@example.com', birthDate: '1992-06-17' }

describe.skipIf(!TEST_DATABASE_URL)('registration contacts after access reset (real Postgres)', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL, TOTP_ENCRYPTION_KEY: randomBytes(32).toString('base64') }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  })

  const cookieOf = (response: LightMyRequestResponse) => response.cookies.find((cookie) => cookie.name === SESSION_COOKIE)!.value
  const rowOf = async (id: string) => (await testDb.db.select().from(users).where(eq(users.id, id)))[0]!
  const me = (session: string) => app.inject({ method: 'GET', url: '/api/auth/me', cookies: { [SESSION_COOKIE]: session } })
  const login = (login: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { login, password } })

  async function invitation(inviteUrl: string) {
    const token = inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)
    const info = await app.inject({ method: 'GET', url: `/api/invites/${token}` })
    expect(info.statusCode, info.body).toBe(200)
    return { token, secret: info.json().totpSecret as string, info }
  }

  const accept = (invite: { token: string; secret: string }, contacts: object, password = PASSWORD) =>
    app.inject({ method: 'POST', url: `/api/invites/${invite.token}/accept`, payload: { password, code: totpCode(invite.secret, Date.now()), jobTitle: 'Сотрудник', ...contacts } })

  async function registered(login: string) {
    const created = await createUserWithInvite(testDb.db, { login, firstName: 'Имя', lastName: login, managerId: company.ids.o }, { createdBy: null, publicUrl: PUBLIC_URL })
    const invite = await invitation(created.inviteUrl)
    const response = await accept(invite, ORIGINAL)
    expect(response.statusCode, response.body).toBe(200)
    return { id: created.user.id, login, secret: invite.secret, session: cookieOf(response), recoveryCode: response.json().recoveryCodes[0] as string }
  }

  async function reset(id: string) {
    const response = await company.call('o', 'POST', `/api/users/${id}/invite`)
    expect(response.statusCode, response.body).toBe(200)
    return invitation(response.json().inviteUrl)
  }

  it.each([
    ['omitted', {}],
    ['empty strings', { phone: '', email: '', birthDate: '' }],
    ['null', { phone: null, email: null, birthDate: null }],
  ])('preserves %s contacts, keeps them private at GET, and replaces access credentials', async (kind, contacts) => {
    const person = await registered(`preserve-${kind.replace(/ /g, '-')}`)
    const oldChallenge = (await login(person.login, PASSWORD)).json().challenge as string
    const invite = await reset(person.id)
    expect(invite.secret).not.toBe(person.secret)
    expect(invite.info.headers['cache-control']).toBe('no-store')
    expect(Object.keys(invite.info.json()).sort()).toEqual(['firstName', 'jobTitle', 'lastName', 'login', 'otpauthUri', 'totpSecret'])
    expect((await me(person.session)).statusCode).toBe(401)
    expect(await testDb.db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, person.id))).toHaveLength(0)

    const response = await accept(invite, contacts, NEW_PASSWORD)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().me).toMatchObject({ phone: ORIGINAL.phone, email: ORIGINAL.email })
    expect(await rowOf(person.id)).toMatchObject({ ...ORIGINAL, totpEnabled: true })
    expect((await me(cookieOf(response))).statusCode).toBe(200)
    expect(response.json().recoveryCodes).not.toContain(person.recoveryCode)
    expect((await login(person.login, PASSWORD)).statusCode).toBe(401)
    expect((await login(person.login, NEW_PASSWORD)).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challenge: oldChallenge, recoveryCode: person.recoveryCode } })).statusCode).toBe(401)
    const challenge = (await login(person.login, NEW_PASSWORD)).json().challenge as string
    const verified = await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { challenge, code: totpCode(invite.secret, Date.now() + 30_000) } })
    expect(verified.statusCode, verified.body).toBe(200)
  })

  it('updates nonempty contacts and permits clearing them after signing in', async () => {
    const person = await registered('replace-contacts')
    const response = await accept(await reset(person.id), UPDATED)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.json().me).toMatchObject({ phone: UPDATED.phone, email: UPDATED.email })
    expect(await rowOf(person.id)).toMatchObject(UPDATED)
    const cleared = await app.inject({ method: 'PATCH', url: '/api/users/me', cookies: { [SESSION_COOKIE]: cookieOf(response) }, payload: { phone: '', email: '', birthDate: '' } })
    expect(cleared.statusCode, cleared.body).toBe(200)
    expect(await rowOf(person.id)).toMatchObject({ phone: null, email: null, birthDate: null })
  })

  it('accepts a new employee with no optional contacts', async () => {
    const created = await createUserWithInvite(testDb.db, { login: 'no-contacts', firstName: 'Имя', lastName: 'Фамилия', managerId: company.ids.o }, { createdBy: null, publicUrl: PUBLIC_URL })
    const response = await accept(await invitation(created.inviteUrl), {})
    expect(response.statusCode, response.body).toBe(200)
    expect(await rowOf(created.user.id)).toMatchObject({ phone: null, email: null, birthDate: null })
  })

  it('keeps a profile edit committed after the invitation was read, while acceptance waits on the user row', async () => {
    const person = await registered('profile-first')
    const invite = await reset(person.id)
    const editor = new pg.Client({ connectionString: testDb.pool.options.connectionString })
    await editor.connect()
    let accepting: Promise<LightMyRequestResponse> | undefined
    try {
      await editor.query('BEGIN')
      await editor.query('UPDATE users SET phone = $2, email = $3, birth_date = $4 WHERE id = $1', [person.id, UPDATED.phone, UPDATED.email, UPDATED.birthDate])
      accepting = observed(accept(invite, { phone: '', email: '', birthDate: '' }).then((response) => response))
      await waitForLockWaiters(testDb, 1)
      await editor.query('COMMIT')
      const response = await accepting
      expect(response.statusCode, response.body).toBe(200)
      expect(response.json().me).toMatchObject({ phone: UPDATED.phone, email: UPDATED.email })
      expect(await rowOf(person.id)).toMatchObject(UPDATED)
    } finally {
      await editor.query('ROLLBACK')
      await editor.end()
      await accepting
    }
  })

  it('lets a profile edit queued after the acceptance update win once registration commits', async () => {
    const person = await registered('accept-first')
    const invite = await reset(person.id)
    const gate = await holdLock(testDb, 'SELECT id FROM invites WHERE user_id = $1 AND used_at IS NULL FOR UPDATE', [person.id])
    let accepting: Promise<LightMyRequestResponse> | undefined
    let editing: Promise<unknown> | undefined
    try {
      accepting = observed(accept(invite, {}).then((response) => response))
      await waitForLockWaiters(testDb, 1)
      editing = observed(testDb.db.update(users).set(UPDATED).where(eq(users.id, person.id)).then((result) => result))
      await waitForLockWaiters(testDb, 2)
    } finally {
      await gate.release()
      await Promise.all([accepting, editing])
    }
    expect((await accepting!).statusCode).toBe(200)
    expect(await rowOf(person.id)).toMatchObject(UPDATED)
  })
})
