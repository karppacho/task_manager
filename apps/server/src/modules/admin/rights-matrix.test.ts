import type { AddressInfo } from 'node:net'
import { ADMIN_RIGHTS, type AdminRight, type CreateUserResponse, type Task, type WsEvent } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { createCompany, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeOffice, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import * as actorModule from '../rights/actor'

/**
 * Each of the eleven rights on the server: given, not given, the person's «нет» over the department's «да»,
 * taken away — the very next request sees it. Then the same rights on the live channel: a right taken away stops what
 * the socket is sent, a blocked account loses its socket. `l2` (an assistant, no reports, no tasks of their own) is the
 * person whose rights change; everyone else keeps the roles of test/company.ts.
 */
describe.skipIf(!TEST_DATABASE_URL)('administrator rights: one by one', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  let unitId: string
  let officeId: string
  let privateTask: Task
  let pendingId: string
  let counter = 0

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    unitId = await makeUnit(testDb.db, 'Кадры')
    officeId = await makeOffice(testDb.db, 'Офис Б')
    await place(testDb.db, company.ids.l2, { unitId })
    // m2 → e3 in the d2 branch: l2 (alone in their subtree) does not see it.
    privateTask = await createTask('m2', { title: 'Чужая ветка', responsibleId: company.ids.e3 })
    // An invitation nobody has used yet: the account has no password.
    const invited = await company.call('adm', 'POST', '/api/users', { login: 'pending', firstName: 'Ждёт', lastName: 'Приглашения', managerId: company.ids.d2 })
    expect(invited.statusCode, invited.body).toBe(201)
    pendingId = invited.json<CreateUserResponse>().user.id
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  async function createTask(who: Person, body: Record<string, unknown>): Promise<Task> {
    const response = await company.call(who, 'POST', '/api/tasks', { dueDate: '2099-01-14', title: 'Задача', ...body })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<Task>()
  }

  const ok = (response: { statusCode: number }) => response.statusCode >= 200 && response.statusCode < 300

  /** A task of m1 for e1 where l2 is a coexecutor: visible to l2, not theirs; «Горит» is taken off again afterwards. */
  async function sharedTask() {
    const task = await createTask('m1', { responsibleId: company.ids.e1, coexecutorIds: [company.ids.l2] })
    return { task, done: () => company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { priority: 'high' }) }
  }

  /** What each right opens for l2, as a request that is refused without it and goes through with it. */
  const PROBES: Record<AdminRight, () => Promise<boolean>> = {
    // The link again for someone who never signed in: right 1 (a manager would not need it for their own, l2 has no reports).
    invite: async () => ok(await company.call('l2', 'POST', `/api/users/${pendingId}/invite`)),
    // Another branch's person: a manager above them, or right 2.
    set_structure: async () => ok(await company.call('l2', 'PATCH', `/api/users/${company.ids.e3}`, { officeId })),
    edit_profile: async () => ok(await company.call('l2', 'PATCH', `/api/users/${company.ids.e3}`, { firstName: 'Е3' })),
    // Nobody is blocked: unblocking someone who works is a no-op, but it asks for the right first.
    block: async () => ok(await company.call('l2', 'POST', `/api/users/${company.ids.e3}/unblock`)),
    see_all_tasks: async () => ok(await company.call('l2', 'GET', `/api/tasks/${privateTask.id}`)),
    manage_units: async () => ok(await company.call('l2', 'POST', '/api/offices', { name: `Офис ${(counter += 1)}` })),
    see_pulse: async () => ok(await company.call('l2', 'GET', `/api/pulse/${company.ids.e3}`)),
    manage_groups: async () => ok(await company.call('l2', 'GET', '/api/chats/deleted')),
    set_hot: async () => {
      const { task, done } = await sharedTask()
      const response = await company.call('l2', 'PATCH', `/api/tasks/${task.id}`, { priority: 'hot' })
      await done()
      return ok(response)
    },
    grant_rights: async () => ok(await company.call('l2', 'GET', `/api/users/${company.ids.e3}/rights`)),
    edit_tasks: async () => {
      const { task, done } = await sharedTask()
      const response = await company.call('l2', 'PATCH', `/api/tasks/${task.id}`, { title: 'Переименована' })
      await done()
      return ok(response)
    },
  }

  async function reset(): Promise<void> {
    await grantPerson(testDb.db, company.ids.l2, {})
    await grantUnit(testDb.db, unitId, [])
  }

  describe.each(ADMIN_RIGHTS)('right $number «$label»', ({ key }) => {
    it('works for the person who has it, not for others; a «нет» of the person beats the department; taking it away is felt at once', async () => {
      const probe = PROBES[key]
      await reset()
      expect(await probe(), 'nobody gave it').toBe(false)

      await grantPerson(testDb.db, company.ids.l2, { [key]: true })
      expect(await probe(), 'given to the person').toBe(true)

      await grantPerson(testDb.db, company.ids.l2, {})
      expect(await probe(), 'taken from the person: the very next request').toBe(false)

      await grantUnit(testDb.db, unitId, [key])
      expect(await probe(), 'given to the department').toBe(true)

      await grantPerson(testDb.db, company.ids.l2, { [key]: false })
      expect(await probe(), 'the person’s «нет» over the department’s «да»').toBe(false)

      await grantPerson(testDb.db, company.ids.l2, {})
      expect(await probe(), 'the «нет» removed: the department’s right is back').toBe(true)

      await grantUnit(testDb.db, unitId, [])
      expect(await probe(), 'taken from the department: the very next request').toBe(false)
      await reset()
    })
  })

  it('shows the viewer their own rights, in every answer that carries them, and nobody else’s', async () => {
    await reset()
    await grantPerson(testDb.db, company.ids.l2, { invite: true, see_pulse: true })
    await grantUnit(testDb.db, unitId, ['edit_profile'])
    const rightsIn = async (url: string, pick: (body: any) => any) => pick((await company.call('l2', 'GET', url)).json())
    expect(await rightsIn('/api/auth/me', (b) => b.me.rights)).toEqual(['invite', 'edit_profile', 'see_pulse'])
    expect(await rightsIn('/api/workspace', (b) => b.me.rights)).toEqual(['invite', 'edit_profile', 'see_pulse'])
    const directory = (await company.call('l2', 'GET', '/api/directory')).json()
    expect(JSON.stringify(directory)).not.toContain('"rights"')
    await reset()
  })

  it('the HR clerk of the PM’s example (rights 1–3) sees no one else’s tasks and cannot set «Горит»', async () => {
    await reset()
    await grantPerson(testDb.db, company.ids.l2, { invite: true, set_structure: true, edit_profile: true })
    // The tasks of another branch stay hidden: the card answers 404 and the board does not list it.
    expect((await company.call('l2', 'GET', `/api/tasks/${privateTask.id}`)).statusCode).toBe(404)
    const board = (await company.call('l2', 'GET', '/api/workspace')).json<{ tasks: Task[] }>().tasks
    expect(board.map((task) => task.id)).not.toContain(privateTask.id)
    // «Горит» on a task they can see but did not set is not theirs to set.
    const { task, done } = await sharedTask()
    const hot = await company.call('l2', 'PATCH', `/api/tasks/${task.id}`, { priority: 'hot' })
    expect(hot.statusCode, hot.body).toBe(403)
    expect((await company.call('l2', 'PATCH', `/api/tasks/${task.id}`, { title: 'Не моя' })).statusCode).toBe(403)
    await done()
    // What the rights do give: invite anywhere, move people, edit names and roles.
    const invited = await company.call('l2', 'POST', '/api/users', { login: 'clerk.hire', firstName: 'Новый', lastName: 'Сотрудник', managerId: company.ids.m2 })
    expect(invited.statusCode, invited.body).toBe(201)
    expect(invited.json<CreateUserResponse>().user.managerId).toBe(company.ids.m2)
    expect((await company.call('l2', 'PATCH', `/api/users/${company.ids.e3}`, { jobTitle: 'Старший', managerId: company.ids.m1 })).statusCode).toBe(200)
    // And not the rest of the list: no rights for rights, groups, units, blocking, the pulse of everyone.
    for (const url of [`/api/users/${company.ids.e3}/rights`, '/api/chats/deleted', '/api/admin/journal', '/api/admin/places']) {
      expect((await company.call('l2', 'GET', url)).statusCode, url).toBe(403)
    }
    expect((await company.call('l2', 'POST', `/api/users/${company.ids.e2}/disable`)).statusCode).toBe(403)
    await reset()
  })

  // ---------- the live channel ----------

  describe('the live channel', () => {
    let base: string

    beforeAll(async () => {
      await app.listen({ port: 0, host: '127.0.0.1' })
      base = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/ws`
    })

    /** Opens a socket of `who`; `next()` waits for the next frame of the given types, `closed` for its end. */
    async function connect(who: Person, types: WsEvent['type'][] = ['message.created']) {
      const socket = new WebSocket(base, { headers: { cookie: `tm_session=${company.tokens[who]}` } })
      const frames: WsEvent[] = []
      const waiters: ((event: WsEvent) => void)[] = []
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString()) as WsEvent
        if (!types.includes(event.type)) return
        const waiter = waiters.shift()
        if (waiter) waiter(event)
        else frames.push(event)
      })
      const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve())
        socket.once('error', reject)
      })
      const next = () =>
        new Promise<WsEvent>((resolve, reject) => {
          const queued = frames.shift()
          if (queued) return resolve(queued)
          const timer = setTimeout(() => reject(new Error(`no frame for ${who}`)), 5000)
          waiters.push((event) => {
            clearTimeout(timer)
            resolve(event)
          })
        })
      return { socket, next, closed }
    }

    const say = async (who: Person, chatKey: string, body: string) => {
      const response = await company.call(who, 'POST', `/api/chats/${chatKey}/messages`, { body })
      expect(response.statusCode, response.body).toBe(201)
    }

    it('stops sending the chat of tasks nobody shows once right 5 is taken away — from the person or from the department', async () => {
      await reset()
      await grantPerson(testDb.db, company.ids.l2, { see_all_tasks: true })
      const l2 = await connect('l2')
      try {
        await say('m2', privateTask.id, 'видно с правом 5')
        expect(await l2.next()).toMatchObject({ type: 'message.created', message: { body: 'видно с правом 5' } })

        // Taken away by someone who hands out rights: the open socket takes it at once, not at the next heartbeat.
        const taken = await company.call('adm', 'PUT', `/api/users/${company.ids.l2}/rights`, { rights: { see_all_tasks: null } })
        expect(taken.statusCode, taken.body).toBe(200)
        await say('m2', privateTask.id, 'уже не видно')
        await say('m2', 'general', 'общий чат')
        expect(await l2.next()).toMatchObject({ message: { body: 'общий чат' } })

        // The department’s right works the same way, in both directions.
        const given = await company.call('adm', 'PUT', `/api/units/${unitId}/rights`, { rights: ['see_all_tasks'] })
        expect(given.statusCode, given.body).toBe(200)
        await say('m2', privateTask.id, 'видно через отдел')
        expect(await l2.next()).toMatchObject({ message: { body: 'видно через отдел' } })
        expect((await company.call('adm', 'PUT', `/api/units/${unitId}/rights`, { rights: [] })).statusCode).toBe(200)
        await say('m2', privateTask.id, 'снова не видно')
        await say('m2', 'general', 'опять общий')
        expect(await l2.next()).toMatchObject({ message: { body: 'опять общий' } })
      } finally {
        l2.socket.close()
        await reset()
      }
    })

    it('closes the socket of an account that is blocked, or whose sign-in is reset', async () => {
      const e2 = await connect('e2')
      const blocked = await company.call('adm', 'POST', `/api/users/${company.ids.e2}/disable`)
      expect(blocked.statusCode, blocked.body).toBe(200)
      expect(await e2.closed).toBe(4401)

      const e3 = await connect('e3')
      const reissued = await company.call('adm', 'POST', `/api/users/${company.ids.e3}/invite`)
      expect(reissued.statusCode, reissued.body).toBe(200)
      expect(await e3.closed).toBe(4401)
    })

    /** How a channel ended, or «open» if it did not within a few seconds: a channel kept open fails the test, it does not hang it. */
    const within = (closed: Promise<number>, who: string) =>
      Promise.race([closed, new Promise<string>((resolve) => setTimeout(resolve, 5000, `${who} is still open`))])

    // The rights of the live channel are read from the database on a change; when that read fails the hub cannot tell what the
    // person may see, and a channel that might hold more than they now do is not kept (the page opens a new one, whose rights are
    // read at the handshake). The request itself succeeded: the change is already committed.
    it('closes the channel of a blocked account, and of a person whose rights changed, even when the rights cannot be read', async () => {
      await reset()
      // Only the read of the live channel fails (it reads on the pool); the rights checks of a request read inside their transaction.
      const loadActors = actorModule.loadActors
      const unreadable = vi.spyOn(actorModule, 'loadActors').mockImplementation(async (conn, ids) => {
        if (conn === testDb.db) throw new Error('database is down')
        return loadActors(conn, ids)
      })
      const e1 = await connect('e1')
      const l2 = await connect('l2')
      try {
        // A blocked account is no one by definition: nothing needs reading to close its channel.
        const blocked = await company.call('adm', 'POST', `/api/users/${company.ids.e1}/disable`)
        expect(blocked.statusCode, blocked.body).toBe(200)
        expect(await within(e1.closed, 'e1')).toBe(4401)

        const granted = await company.call('adm', 'PUT', `/api/users/${company.ids.l2}/rights`, { rights: { see_pulse: true } })
        expect(granted.statusCode, granted.body).toBe(200)
        expect(await within(l2.closed, 'l2')).toBe(4401)
        expect(unreadable).toHaveBeenCalled()
      } finally {
        unreadable.mockRestore()
        e1.socket.close()
        l2.socket.close()
        await company.call('adm', 'POST', `/api/users/${company.ids.e1}/unblock`)
        await reset()
      }
    })
  })
})
