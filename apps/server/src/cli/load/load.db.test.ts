import type { AddressInfo } from 'node:net'
import type { Task, UnreadDto, WorkspaceDto } from '@task-manager/shared/model'
import { asc, count, eq, sql } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { hashToken } from '../../auth'
import { loadConfig } from '../../config'
import { chatReads, checklistItems, messages, sessions, taskCoexecutors, tasks, units, users } from '../../db/schema'
import { doneWindowStart, keepWindow } from '../../modules/tasks/archive'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { UsageError } from './args'
import { Api, cookieOf, jsonOf } from './http'
import { measure } from './measurer'
import { EMPLOYEE_LOGIN, OWNER_LOGIN, planLoad, taskViewers, type PlannedTask } from './plan'
import { runLoad, StartError } from './runner'
import { OFFICES, seedLoadData, sessionToken, type SeedSummary } from './seed-data'

// The commands against a real database and a real server in this process: the seed fills it, the server answers as it does for
// people, and measure and run talk to it over HTTP and the live channel.
const SEED = { tasks: 240, people: 20, months: 4, now: new Date() }

describe.skipIf(!TEST_DATABASE_URL)('the load commands on a database', { timeout: 120_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let base: string
  let summary: SeedSummary
  let api: Api

  beforeAll(async () => {
    testDb = await createTestDb()
    summary = await seedLoadData(testDb.db, SEED)
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.listen({ host: '127.0.0.1', port: 0 })
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    api = new Api(base)
  }, 120_000)

  afterAll(async () => {
    api?.close()
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const total = async (table: PgTable) => (await testDb.db.select({ n: count() }).from(table))[0]!.n

  /** The plan the seed made: the same numbers, the same departments, the same moment — the same company and history. */
  async function samePlan() {
    const unitRows = await testDb.db.select({ name: units.name }).from(units).orderBy(asc(units.sort), asc(units.name))
    return planLoad({ people: SEED.people, units: unitRows.map((unit) => unit.name), offices: OFFICES, tasks: SEED.tasks, months: SEED.months, now: SEED.now.getTime() })
  }

  it('fills the tables with what the summary says', async () => {
    expect(summary).toMatchObject({ users: 21, directors: 1, managers: 3, employees: 16, tasks: 240, messages: 720 })
    expect(await total(users)).toBe(21)
    expect(await total(sessions)).toBe(21)
    expect(await total(tasks)).toBe(240)
    expect(await total(messages)).toBe(720)
    expect(await total(taskCoexecutors)).toBe(summary.coexecutors)
    expect(await total(checklistItems)).toBe(summary.checklistItems)
    expect(await total(chatReads)).toBe(summary.readMarkers)
    const [open] = await testDb.db.select({ n: count() }).from(tasks).where(sql`status <> 'done'`)
    expect(open!.n).toBe(summary.openTasks)
    expect(summary.openTasks / summary.tasks).toBeGreaterThan(0.1)
    expect(summary.openTasks / summary.tasks).toBeLessThan(0.2)
  })

  it('gives every task three messages, and every person a session with the cookie token of the check stands', async () => {
    const perTask = await testDb.db.select({ n: count() }).from(messages).groupBy(messages.taskId)
    expect(perTask).toHaveLength(240)
    expect(new Set(perTask.map((row) => row.n))).toEqual(new Set([3]))
    const [owner] = await testDb.db.select({ hash: sessions.tokenHash }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(eq(users.login, OWNER_LOGIN))
    expect(owner!.hash).toBe(hashToken('tok-owner'))
    expect(sessionToken('emp001')).toBe('tok-emp001')
  })

  it('refuses a database that already has people, and leaves it as it was', async () => {
    await expect(seedLoadData(testDb.db, SEED)).rejects.toBeInstanceOf(UsageError)
    expect(await total(users)).toBe(21)
    expect(await total(tasks)).toBe(240)
  })

  it('leaves the database empty when a write fails half way (one transaction)', async () => {
    const other = await createTestDb()
    try {
      // The messages are written after the people and the tasks: a constraint that refuses them breaks the seed in the middle.
      await other.db.execute(sql`alter table messages add constraint no_messages check (false) not valid`)
      await expect(seedLoadData(other.db, SEED)).rejects.toThrow()
      const count = async (table: string) => (await other.db.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`))).rows[0]!.n
      expect(await count('users')).toBe(0)
      expect(await count('tasks')).toBe(0)
      expect(await count('offices')).toBe(0)
      expect(await count('sessions')).toBe(0)
    } finally {
      await other.drop()
    }
  })

  /**
   * What the app gives a person since the window of the list («Долг» 16): the tasks of the plan they see, cut by its rule — the open
   * ones, those done in the last 30 days, and the families with a member of those. The plan decides who sees what; the window is
   * the rule of tasks/archive.ts.
   */
  function inTheWindow(plan: { tasks: readonly PlannedTask[] }, seen: readonly Set<number>[], index: number): number {
    const mine = plan.tasks.flatMap((task, t) =>
      seen[t]!.has(index)
        ? [{ id: String(t), parentId: task.parent === null ? null : String(task.parent), status: task.status, completedAt: task.completedAt === null ? null : new Date(task.completedAt).toISOString() } as Task]
        : [],
    )
    return keepWindow(mine, doneWindowStart(new Date())).length
  }

  it('shows the owner every task of the window and everyone else just what they may see in it (the plan and the app agree)', async () => {
    const plan = await samePlan()
    const viewers = taskViewers(plan.company, plan.tasks)
    const checked: string[] = []
    for (const [index, person] of plan.company.people.entries()) {
      const reply = await api.request('GET', '/api/workspace', { cookie: cookieOf(person.login) })
      expect(reply.status, person.login).toBe(200)
      const workspace = jsonOf<WorkspaceDto>(reply)!
      expect(workspace.tasks.length, `tasks of ${person.login}`).toBe(inTheWindow(plan, viewers, index))
      checked.push(person.login)
    }
    expect(checked).toHaveLength(21)
    const owner = jsonOf<WorkspaceDto>(await api.request('GET', '/api/workspace', { cookie: cookieOf(OWNER_LOGIN) }))!
    // The history goes four months back: the window leaves the open tasks and the last 30 days of the rest.
    expect(owner.tasks.length).toBe(inTheWindow(plan, viewers, 0))
    expect(owner.tasks.length).toBeLessThan(240)
    expect(owner.tasks.length).toBeGreaterThan(plan.tasks.filter((task) => task.status !== 'done').length - 1)
    expect(owner.doneSince).toBe(doneWindowStart(new Date()).toISOString())
    expect(owner.users).toHaveLength(21)
    const employee = jsonOf<WorkspaceDto>(await api.request('GET', '/api/workspace', { cookie: cookieOf(EMPLOYEE_LOGIN) }))!
    expect(employee.tasks.length).toBeLessThan(120)
    expect(employee.tasks.length).toBeGreaterThan(0)
  })

  it('leaves unread what the plan leaves unread: tasks a person sees, has no marker for, and others wrote in', async () => {
    const plan = await samePlan()
    const viewers = taskViewers(plan.company, plan.tasks)
    const marked = new Set(plan.reads.map((read) => `${read.person}:${read.task}`))
    for (const [index, person] of plan.company.people.entries()) {
      if (index % 4 !== 0) continue // a quarter of the people is enough, the owner among them
      const unread = jsonOf<UnreadDto>(await api.request('GET', '/api/chats/unread', { cookie: cookieOf(person.login) }))!
      const expected = plan.tasks.filter(
        (task, t) => viewers[t]!.has(index) && !marked.has(`${index}:${t}`) && task.messages.some((message) => message.author !== index),
      ).length
      expect(Object.keys(unread.tasks).length, `unread chats of ${person.login}`).toBe(expected)
    }
  })

  it('measures the size, the gzip and the time of the three answers for the owner and an employee', async () => {
    const report = await measure({ base, logins: [OWNER_LOGIN, EMPLOYEE_LOGIN], runs: 3, baselineMs: 100 })
    expect(report.runs).toBe(3)
    expect(report.machine.cores).toBeGreaterThan(0)
    const [owner, employee] = report.people
    // The window of the list: the open tasks and the last 30 days of the 240 over four months.
    const ownerTasks = owner!.tasks!
    expect(owner).toMatchObject({ login: 'owner', role: 'owner' })
    expect(ownerTasks).toBeLessThan(240)
    expect(ownerTasks).toBeGreaterThan(summary.openTasks - 1)
    expect(employee).toMatchObject({ login: 'emp001', role: 'member' })
    expect(employee!.tasks!).toBeLessThan(ownerTasks)
    for (const person of report.people) {
      expect(person.endpoints.map((endpoint) => endpoint.path)).toEqual(['/api/workspace', '/api/chats/unread', '/api/notifications/unread'])
      for (const endpoint of person.endpoints) {
        expect(endpoint.errors).toBe(0)
        expect(endpoint.ms.count).toBe(3)
        expect(endpoint.ms.p50).toBeGreaterThan(0)
        expect(endpoint.ms.p95!).toBeGreaterThanOrEqual(endpoint.ms.p50!)
        expect(endpoint.bytes).toBeGreaterThan(0)
        expect(endpoint.coldMs).toBeGreaterThan(0)
      }
    }
    const workspace = owner!.endpoints[0]!
    expect(workspace.bytes!).toBeGreaterThan(ownerTasks * 400) // ~0.8 KB a task (and the 21 people besides)
    expect(workspace.gzipBytes!).toBeLessThan(workspace.bytes! / 3)
    expect(workspace.facts).toBe(`${ownerTasks} задач, 21 человек`)
    expect(employee!.endpoints[0]!.bytes!).toBeLessThan(workspace.bytes!)
    expect(owner!.endpoints[2]!.facts).toBe('непрочитанных: 0')
  })

  it('reports a login without a session as 401 and does not time it', async () => {
    const report = await measure({ base, logins: ['nobody'], runs: 3, baselineMs: 100 })
    const [person] = report.people
    expect(person!.endpoints).toHaveLength(1)
    expect(person!.endpoints[0]).toMatchObject({ status: 401, errors: 1, bytes: null })
  })

  it('runs clients that open the channel, load the lists, act, and take a changed task from the event with no reload — and counts it all', async () => {
    const before = { messages: await total(messages), tasks: await total(tasks) }
    const report = await runLoad({ base, owner: OWNER_LOGIN, clients: 4, seconds: 3, actionsPerSecond: 3, drainSeconds: 30, baselineMs: 100 })

    expect(report.clients).toHaveLength(4)
    expect(report.clients[0]).toEqual({ login: 'owner', level: 0 })
    expect(new Set(report.clients.map((seat) => seat.login)).size).toBe(4)
    // The first load: the list and the two counters for each client.
    expect(report.start.find((row) => row.label === 'GET /api/workspace')?.requests).toBe(4)
    expect(report.start.find((row) => row.label === 'GET /api/chats/unread')?.requests).toBe(4)
    expect(report.start.find((row) => row.label === 'GET /api/notifications/unread')?.requests).toBe(4)

    // The actions went through the usual routes and changed the database.
    expect(report.actions.sent).toBeGreaterThanOrEqual(6)
    expect(report.actions.ok).toBeGreaterThanOrEqual(Math.floor(report.actions.sent * 0.6))
    expect(await total(messages)).toBe(before.messages + report.actions.byKind.message.ok)
    expect(await total(tasks)).toBe(before.tasks + report.actions.byKind.create.ok)

    // Events came with the task in them (the channel is opened with ?v=2), and the clients put it in place: the list is not loaded again.
    // The actions here (a message, an edit, a new task, a completion) change nobody’s participation, so no tasks.resync comes either.
    expect(report.events.total).toBeGreaterThan(0)
    expect(report.events.byType['task.changed'] ?? 0).toBeGreaterThan(0)
    expect(report.events.byType['tasks.resync'] ?? 0).toBe(0)
    expect(report.reloads.list.triggerEvents).toBe(0)
    expect(report.reloads.list.reloads).toBe(0)
    expect(report.addresses.find((row) => row.label === 'GET /api/workspace'), 'the list is read at the start only').toBeUndefined()
    // The counters of the chats are read on the events of the chats: the messages.
    expect(report.reloads.unread.reloads).toBeGreaterThan(0)
    expect(report.reloads.unread.triggerEvents).toBeLessThan(report.events.total)
    expect(report.addresses.find((row) => row.label === 'GET /api/chats/unread')!.requests).toBe(report.reloads.unread.reloads)

    // Every action that worked reached somebody, and the delay is a number.
    expect(report.actionToEvent.actionsWithoutEvent).toBe(0)
    expect(report.actionToEvent.pairs).toBeGreaterThanOrEqual(report.actions.ok)
    expect(report.actionToEvent.ms.p95!).toBeGreaterThanOrEqual(report.actionToEvent.ms.p50!)

    expect(report.unfinished).toBe(0)
    expect(report.socketsLost).toBe(0)
    expect(report.server).toMatchObject({ pid: null })
    expect('skipped' in report.server).toBe(true)
    expect(report.machine.cores).toBeGreaterThan(0)
  })

  it('stops with a text that says what to check when the owner has no session', async () => {
    const refused = runLoad({ base, owner: 'nobody', clients: 2, seconds: 1, baselineMs: 50 })
    await expect(refused).rejects.toBeInstanceOf(StartError)
    await expect(refused).rejects.toThrow(/tok-nobody/)
  })

  it('stops with a text that says what to check when no server listens at the address', async () => {
    await expect(runLoad({ base: 'http://127.0.0.1:1', owner: OWNER_LOGIN, clients: 2, seconds: 1, baselineMs: 50 })).rejects.toThrow(/сокет \/api\/ws не открылся.*адрес сервера/)
  })
})
