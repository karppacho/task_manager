import type { CreateUserResponse, EmployeeCardDto, UserDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { sessions, userJobTitles, users } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { liveHub } from '../chats/hub'

// People rules end to end on the test company:
//   o ─ d1 ─ m1 ─ e1, e2, x (disabled)      d1 ─ l2
//     ─ d2 ─ m2 ─ e3, adm (administrator)
//     ─ z (no manager in the data)

const PUBLIC_URL = 'http://localhost:5173'

/** A throwaway database with the test company and an app on top; one per describe because the tests change the tree. */
function useCompany() {
  const ctx = {} as { testDb: TestDb, app: FastifyInstance, company: Company }
  beforeAll(async () => {
    ctx.testDb = await createTestDb()
    ctx.app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL }), { db: ctx.testDb.db })
    await ctx.app.ready()
    ctx.company = await createCompany(ctx.testDb, ctx.app)
  }, 60_000)
  afterAll(async () => {
    await ctx.app?.close()
    await ctx.testDb?.drop()
  })
  return ctx
}

const newPerson = (login: string, extra: object = {}) => ({ login, firstName: 'Имя', lastName: login, ...extra })

describe.skipIf(!TEST_DATABASE_URL)('people: card, invite, own contacts', { timeout: 30_000 }, () => {
  const ctx = useCompany()
  const broadcast = vi.spyOn(liveHub, 'broadcast')
  afterEach(() => broadcast.mockClear())

  it('shows any card to any signed-in user; 401 without a session, 404 for strangers', async () => {
    const { company } = ctx
    const response = await company.call('e1', 'GET', `/api/users/${company.ids.o}`)
    expect(response.statusCode).toBe(200)
    const card = response.json() as EmployeeCardDto
    expect(card.user).toMatchObject({ id: company.ids.o, role: 'owner', jobTitle: 'Роль o', managerId: null })
    expect(card.user).not.toHaveProperty('passwordHash')
    // The owner's direct reports include z, who has no manager in the data.
    expect(new Set(card.reportIds)).toEqual(new Set([company.ids.d1, company.ids.d2, company.ids.z]))

    expect((await company.call('x', 'GET', `/api/users/${company.ids.o}`)).statusCode).toBe(401)
    expect((await company.call('e1', 'GET', '/api/users/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404)
    expect((await company.call('e1', 'GET', '/api/users/not-a-uuid')).statusCode).toBe(404)
  })

  it('lists the job title history newest first and direct reports with active people first', async () => {
    const { company, testDb } = ctx
    await testDb.db.insert(userJobTitles).values([
      { userId: company.ids.m1, title: 'Стажёр', changedAt: new Date('2025-01-01T00:00:00Z') },
      { userId: company.ids.m1, title: 'Инженер', changedBy: company.ids.d1, changedAt: new Date('2026-03-01T00:00:00Z') },
    ])
    const card = (await company.call('e2', 'GET', `/api/users/${company.ids.m1}`)).json() as EmployeeCardDto
    expect(card.jobTitleHistory.map((entry) => entry.title)).toEqual(['Инженер', 'Стажёр'])
    expect(card.jobTitleHistory[0]).toMatchObject({ changedBy: company.ids.d1, changedAt: '2026-03-01T00:00:00.000Z' })
    expect(card.reportIds).toHaveLength(3)
    expect(card.reportIds.at(-1)).toBe(company.ids.x)
  })

  it('lets a manager with active reports invite: the invitee goes under them, a given managerId is ignored', async () => {
    const { company } = ctx
    const response = await company.call('m1', 'POST', '/api/users', newPerson('newbie', { managerId: company.ids.d2, jobTitle: 'Слесарь' }))
    expect(response.statusCode).toBe(201)
    const body = response.json() as CreateUserResponse
    expect(body.user).toMatchObject({ login: 'newbie', managerId: company.ids.m1, jobTitle: 'Слесарь', role: 'member', isAdmin: false })
    expect(body.inviteUrl.startsWith(`${PUBLIC_URL}/invite/`)).toBe(true)
    expect(broadcast).toHaveBeenCalledWith({ type: 'directory.changed' })
  })

  it('refuses invites from people without active reports (cannot_invite)', async () => {
    const { company } = ctx
    for (const who of ['l2', 'e1', 'e3'] as const) {
      const response = await company.call(who, 'POST', '/api/users', newPerson(`by.${who}`))
      expect(response.statusCode).toBe(403)
      expect(response.json().error).toBe('cannot_invite')
    }
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('makes admins pick an active manager; other fields stay as before', async () => {
    const { company } = ctx
    const missing = await company.call('adm', 'POST', '/api/users', newPerson('nomgr'))
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error).toBe('validation')
    const disabled = await company.call('adm', 'POST', '/api/users', newPerson('offmgr', { managerId: company.ids.x }))
    expect(disabled.statusCode).toBe(400)
    const unknown = await company.call('adm', 'POST', '/api/users', newPerson('ghostmgr', { managerId: '00000000-0000-4000-8000-000000000000' }))
    expect(unknown.statusCode).toBe(400)

    const ok = await company.call('adm', 'POST', '/api/users', newPerson('Chosen', { managerId: company.ids.l2 }))
    expect(ok.statusCode).toBe(201)
    expect((ok.json() as CreateUserResponse).user).toMatchObject({ login: 'chosen', managerId: company.ids.l2, isAdmin: false })
    const taken = await company.call('adm', 'POST', '/api/users', newPerson('CHOSEN', { managerId: company.ids.l2 }))
    expect(taken.statusCode).toBe(409)
    expect(taken.json().error).toBe('login_taken')
    const badLogin = await company.call('adm', 'POST', '/api/users', newPerson('кириллица', { managerId: company.ids.l2 }))
    expect(badLogin.statusCode).toBe(400)
  })

  it('lets only the owner hand out isAdmin at invite', async () => {
    const { company } = ctx
    const response = await company.call('d1', 'POST', '/api/users', newPerson('sneaky', { isAdmin: true }))
    expect(response.statusCode).toBe(403)
    expect(response.json().error).toBe('forbidden')
  })

  it('edits own phone and e-mail, and nothing else', async () => {
    const { company, testDb } = ctx
    const response = await company.call('e1', 'PATCH', '/api/users/me', {
      phone: '+7 (900) 123-45-67',
      email: 'e1@example.com',
      jobTitle: 'Директор',
      firstName: 'Хакер',
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ phone: '+7 (900) 123-45-67', email: 'e1@example.com', jobTitle: 'Роль e1', firstName: 'E1' })
    // Everyone sees contacts.
    const card = (await company.call('e3', 'GET', `/api/users/${company.ids.e1}`)).json() as EmployeeCardDto
    expect(card.user).toMatchObject({ phone: '+7 (900) 123-45-67', email: 'e1@example.com' })

    const cleared = await company.call('e1', 'PATCH', '/api/users/me', { phone: '', email: '' })
    expect(cleared.json()).toMatchObject({ phone: null, email: null })
    expect((await company.call('e1', 'PATCH', '/api/users/me', { email: 'not-an-email' })).statusCode).toBe(400)
    expect((await company.call('e1', 'PATCH', '/api/users/me', { phone: 'abc' })).statusCode).toBe(400)
    const [row] = await testDb.db.select().from(users).where(eq(users.id, company.ids.e1))
    expect(row).toMatchObject({ phone: null, email: null, jobTitle: 'Роль e1' })
  })
})

describe.skipIf(!TEST_DATABASE_URL)('people: editing the card and moving people', { timeout: 30_000 }, () => {
  const ctx = useCompany()
  const patch = (who: Parameters<Company['call']>[0], target: keyof Company['ids'], payload: object) =>
    ctx.company.call(who, 'PATCH', `/api/users/${ctx.company.ids[target]}`, payload)

  it('lets someone above (or an admin) edit name, unit and job title; never the person themselves', async () => {
    const { company, testDb } = ctx
    const unitId = (await company.call('d1', 'GET', '/api/directory')).json().units[0].id as string

    const above = await patch('d1', 'e1', { firstName: 'Новое', unitId, jobTitle: 'Старший инженер' })
    expect(above.statusCode).toBe(200)
    expect(above.json()).toMatchObject({ firstName: 'Новое', unitId, jobTitle: 'Старший инженер' })
    expect((await patch('adm', 'e1', { lastName: 'Админов' })).statusCode).toBe(200)
    expect((await patch('o', 'z', { firstName: 'Зет' })).statusCode).toBe(200)

    expect((await patch('e1', 'e1', { jobTitle: 'Директор' })).statusCode).toBe(403)
    expect((await patch('adm', 'adm', { firstName: 'Сам' })).statusCode).toBe(403)
    // The owner has nobody above, so edits their own card.
    expect((await patch('o', 'o', { jobTitle: 'Собственник' })).statusCode).toBe(200)
    expect((await patch('m1', 'd1', { firstName: 'Снизу' })).statusCode).toBe(403)
    expect((await patch('e2', 'e1', { firstName: 'Сосед' })).statusCode).toBe(403)
    expect((await patch('d2', 'e1', { firstName: 'Чужая ветка' })).statusCode).toBe(403)
    expect((await patch('d1', 'e1', { jobTitle: '' })).statusCode).toBe(400)
    expect((await company.call('d1', 'PATCH', '/api/users/not-a-uuid', { firstName: 'X' })).statusCode).toBe(404)

    const rows = await testDb.db.select().from(userJobTitles).where(eq(userJobTitles.userId, company.ids.e1))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ title: 'Старший инженер', changedBy: company.ids.d1 })
    const [e1] = await testDb.db.select().from(users).where(eq(users.id, company.ids.e1))
    expect(e1?.lastName).toBe('Админов')
  })

  it('writes no history row when the job title does not change', async () => {
    const { company, testDb } = ctx
    await patch('d1', 'e2', { jobTitle: 'Роль e2', firstName: 'Иначе' })
    expect(await testDb.db.select().from(userJobTitles).where(eq(userJobTitles.userId, company.ids.e2))).toHaveLength(0)
  })

  it('lets a manager move people only inside their own branch', async () => {
    const { company } = ctx
    const spy = vi.spyOn(liveHub, 'broadcast')
    const inside = await patch('d1', 'e1', { managerId: company.ids.l2 })
    expect(inside.statusCode).toBe(200)
    expect(inside.json().managerId).toBe(company.ids.l2)
    expect(spy).toHaveBeenCalledWith({ type: 'directory.changed' })
    spy.mockRestore()
    // Directly under themselves is inside the branch too.
    expect((await patch('d1', 'e1', { managerId: company.ids.d1 })).json().managerId).toBe(company.ids.d1)

    for (const target of [company.ids.d2, company.ids.o, company.ids.z]) {
      const outside = await patch('d1', 'e1', { managerId: target })
      expect(outside.statusCode).toBe(403)
    }
    // Moving someone from another branch, or a peer, is not allowed either.
    expect((await patch('d1', 'e3', { managerId: company.ids.d1 })).statusCode).toBe(403)
    expect((await patch('m1', 'e1', { managerId: company.ids.e2 })).statusCode).toBe(403)
    expect((await patch('e1', 'e2', { managerId: company.ids.e1 })).statusCode).toBe(403)
  })

  it('lets an admin move people anywhere, but only to an active person', async () => {
    const { company } = ctx
    const moved = await patch('adm', 'e3', { managerId: company.ids.m1 })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().managerId).toBe(company.ids.m1)
    expect((await patch('adm', 'e3', { managerId: company.ids.x })).statusCode).toBe(400)
    expect((await patch('adm', 'e3', { managerId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(400)
    // z has no manager in the data, so a move to an explicit one is a real change.
    expect((await patch('adm', 'z', { managerId: company.ids.d2 })).json().managerId).toBe(company.ids.d2)
  })

  it('rejects loops with manager_cycle and never moves the owner', async () => {
    const { company } = ctx
    const self = await patch('adm', 'm1', { managerId: company.ids.m1 })
    expect(self.statusCode).toBe(409)
    expect(self.json().error).toBe('manager_cycle')
    // m1 under its own report e2 (also for a manager acting inside their branch).
    for (const who of ['adm', 'd1'] as const) {
      const loop = await patch(who, 'm1', { managerId: company.ids.e2 })
      expect(loop.statusCode).toBe(409)
      expect(loop.json().error).toBe('manager_cycle')
    }
    expect((await patch('adm', 'd1', { managerId: company.ids.e1 })).json().error).toBe('manager_cycle')

    const owner = await patch('adm', 'o', { managerId: company.ids.d1 })
    expect(owner.statusCode).toBe(403)
  })

  it('serialises concurrent moves so they cannot form a loop', async () => {
    const { company, testDb } = ctx
    // d2 under d1 and d1 under d2 at the same moment: exactly one may win.
    const [a, b] = await Promise.all([
      patch('adm', 'd1', { managerId: company.ids.d2 }),
      patch('adm', 'd2', { managerId: company.ids.d1 }),
    ])
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409])
    const loser = a.statusCode === 409 ? a : b
    expect(loser.json().error).toBe('manager_cycle')
    const rows = await testDb.db.select({ id: users.id, managerId: users.managerId }).from(users)
    const manager = new Map(rows.map((row) => [row.id, row.managerId]))
    for (const row of rows) {
      const seen = new Set<string>()
      for (let id: string | null = row.id; id; id = manager.get(id) ?? null) {
        expect(seen.has(id)).toBe(false)
        seen.add(id)
      }
    }
  })

  it('lets only the owner change isAdmin; the owner stays an admin', async () => {
    const { company } = ctx
    expect((await patch('d1', 'l2', { isAdmin: true })).statusCode).toBe(403)
    expect((await patch('l2', 'l2', { isAdmin: true })).statusCode).toBe(403)
    expect((await patch('adm', 'l2', { isAdmin: true })).statusCode).toBe(403)
    const promoted = await patch('o', 'l2', { isAdmin: true })
    expect(promoted.statusCode).toBe(200)
    expect(promoted.json().isAdmin).toBe(true)
    // The new admin's existing session has admin rights right away.
    expect((await company.call('l2', 'POST', `/api/users/${company.ids.e2}/invite`)).statusCode).toBe(200)
    expect((await patch('o', 'l2', { isAdmin: false })).json().isAdmin).toBe(false)
    expect((await patch('adm', 'o', { isAdmin: false })).statusCode).toBe(403)
  })
})

describe.skipIf(!TEST_DATABASE_URL)('people: birthday', { timeout: 30_000 }, () => {
  const ctx = useCompany()
  const card = async (who: Parameters<Company['call']>[0], target: keyof Company['ids']) =>
    (await ctx.company.call(who, 'GET', `/api/users/${ctx.company.ids[target]}`)).json() as EmployeeCardDto
  const patch = (who: Parameters<Company['call']>[0], target: keyof Company['ids'], payload: object) =>
    ctx.company.call(who, 'PATCH', `/api/users/${ctx.company.ids[target]}`, payload)

  it('shows the birthday only to the person, those above and admins; never elsewhere', async () => {
    const { company, testDb } = ctx
    await testDb.db.update(users).set({ birthDate: '1990-03-14' }).where(eq(users.id, company.ids.e1))

    for (const who of ['e1', 'd1', 'm1', 'o', 'adm'] as const) {
      expect(await card(who, 'e1'), who).toMatchObject({ birthDate: '1990-03-14', canSeeBirthDate: true })
    }
    for (const who of ['e2', 'l2', 'd2', 'm2', 'e3'] as const) {
      expect(await card(who, 'e1'), who).toMatchObject({ birthDate: null, canSeeBirthDate: false })
    }
    // Looking up the tree: e1 does not see m1's birthday.
    await testDb.db.update(users).set({ birthDate: '1985-01-02' }).where(eq(users.id, company.ids.m1))
    expect(await card('e1', 'm1')).toMatchObject({ birthDate: null, canSeeBirthDate: false })

    const dto = JSON.stringify((await company.call('e3', 'GET', '/api/directory')).json())
    expect(dto).not.toContain('1990-03-14')
    expect(JSON.stringify((await company.call('e3', 'GET', `/api/users/${company.ids.e1}`)).json())).not.toContain('1990-03-14')
  })

  it('lets a person set and clear their own birthday via /users/me', async () => {
    const { company } = ctx
    expect((await company.call('e2', 'PATCH', '/api/users/me', { birthDate: '1992-07-01' })).statusCode).toBe(200)
    expect(await card('e2', 'e2')).toMatchObject({ birthDate: '1992-07-01', canSeeBirthDate: true })
    expect((await company.call('e2', 'PATCH', '/api/users/me', { birthDate: 'вчера' })).statusCode).toBe(400)
    expect((await company.call('e2', 'PATCH', '/api/users/me', { birthDate: '' })).statusCode).toBe(200)
    expect(await card('e2', 'e2')).toMatchObject({ birthDate: null })
  })

  it('lets someone above or an admin set it, and refuses peers and other branches', async () => {
    expect((await patch('d1', 'e1', { birthDate: '1991-05-05' })).statusCode).toBe(200)
    expect(await card('m1', 'e1')).toMatchObject({ birthDate: '1991-05-05' })
    expect((await patch('adm', 'e1', { birthDate: '1991-06-06' })).statusCode).toBe(200)
    expect((await patch('e1', 'e1', { birthDate: '1991-07-07' })).statusCode).toBe(200)
    expect((await patch('e2', 'e1', { birthDate: '2000-01-01' })).statusCode).toBe(403)
    expect((await patch('d2', 'e1', { birthDate: '2000-01-01' })).statusCode).toBe(403)
    expect((await patch('e1', 'm1', { birthDate: '2000-01-01' })).statusCode).toBe(403)
    expect(await card('adm', 'e1')).toMatchObject({ birthDate: '1991-07-07' })
  })
})

describe.skipIf(!TEST_DATABASE_URL)('people: reissuing links and disabling', { timeout: 30_000 }, () => {
  const ctx = useCompany()
  const post = (who: Parameters<Company['call']>[0], target: keyof Company['ids'], action: 'invite' | 'disable') =>
    ctx.company.call(who, 'POST', `/api/users/${ctx.company.ids[target]}/${action}`)

  it('lets only admins reset a used account, never themselves', async () => {
    const { company } = ctx
    expect((await post('d1', 'e1', 'invite')).statusCode).toBe(403)
    const link = await post('adm', 'e1', 'invite')
    expect(link.statusCode).toBe(200)
    expect(link.json().inviteUrl.startsWith(`${PUBLIC_URL}/invite/`)).toBe(true)
    // Password and sessions are reset.
    expect((await company.call('e1', 'GET', '/api/directory')).statusCode).toBe(401)
    expect((await post('adm', 'adm', 'invite')).statusCode).toBe(403)
    expect((await post('adm', 'x', 'invite')).statusCode).toBe(409)
    expect((await company.call('adm', 'POST', '/api/users/not-a-uuid/invite')).statusCode).toBe(404)
  })

  it('lets admins disable accounts, preserving active-report restrictions for the owner too', async () => {
    const { company, testDb } = ctx
    const spy = vi.spyOn(liveHub, 'broadcast')
    expect((await post('d1', 'l2', 'disable')).statusCode).toBe(403)
    expect((await post('adm', 'o', 'disable')).statusCode).toBe(409)

    const busy = await post('adm', 'm1', 'disable')
    expect(busy.statusCode).toBe(409)
    expect(busy.json().error).toBe('has_subordinates')
    expect(spy).not.toHaveBeenCalled()

    const done = await post('adm', 'e2', 'disable')
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({ id: company.ids.e2, disabled: true })
    expect(spy).toHaveBeenCalledWith({ type: 'directory.changed' })
    spy.mockRestore()
    expect(await testDb.db.select().from(sessions).where(eq(sessions.userId, company.ids.e2))).toHaveLength(0)
    expect((await company.call('e2', 'GET', '/api/directory')).statusCode).toBe(401)

    // m1 still has e1 (whose link was not reset here, so e1 is active): disable e1 as well, then m1 may go.
    expect((await post('adm', 'e1', 'disable')).statusCode).toBe(200)
    expect((await post('adm', 'm1', 'disable')).statusCode).toBe(200)
  })

  it('stops counting disabled reports: a manager with only disabled reports cannot invite', async () => {
    const { company } = ctx
    // m2 has e3 and adm; d1 has l2 (m1 is disabled now).
    expect((await company.call('m2', 'POST', '/api/users', newPerson('under.m2'))).statusCode).toBe(201)
    expect((await post('adm', 'e3', 'disable')).statusCode).toBe(200)
    const created = await company.call('adm', 'POST', '/api/users', newPerson('temp', { managerId: company.ids.l2 }))
    const tempId = (created.json() as CreateUserResponse).user.id
    expect((await company.call('l2', 'POST', '/api/users', newPerson('by.l2'))).statusCode).toBe(201)
    expect((await company.call('adm', 'POST', `/api/users/${tempId}/disable`)).statusCode).toBe(200)
    // l2 now has two reports, both created above; disable the second one too.
    const second = (await company.call('adm', 'GET', '/api/directory')).json().users as UserDto[]
    for (const user of second.filter((u) => u.managerId === company.ids.l2 && !u.disabled)) {
      expect((await company.call('adm', 'POST', `/api/users/${user.id}/disable`)).statusCode).toBe(200)
    }
    const refused = await company.call('l2', 'POST', '/api/users', newPerson('by.l2.again'))
    expect(refused.statusCode).toBe(403)
    expect(refused.json().error).toBe('cannot_invite')
  })
})
