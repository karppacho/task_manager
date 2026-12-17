import { randomUUID } from 'node:crypto'
import { buildEmployeeTasksModel, canSee, type EmployeeTasksReadResponse, type Task } from '@task-manager/shared/model'
import { eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { sessions, taskCoexecutors, taskObservers, tasks } from '../../db/schema'
import { createCompany, PEOPLE, type Company, type Person } from '../../test/company'
import { grantPerson } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { loadOrg } from '../org/org'
import * as orgProjection from '../org/org'
import { loadRating } from '../rating/service'
import { loadActors } from '../rights/actor'
import { contextFrom, loadBareTasks } from '../tasks/repository'
import { readEmployeeTasks } from './service'

const NOW = new Date('2026-11-11T10:00:00Z')

describe.skipIf(!TEST_DATABASE_URL)('employee tasks batch API', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const seeded: Record<string, string> = {}
  const db = () => testDb.db
  const ids = () => company.ids
  const read = (who: Person, input: object = {}) => company.call(who, 'POST', '/api/employee-tasks/read', input)
  const taskIds = (group: EmployeeTasksReadResponse['team']) => Object.values(group.taskIds).flat().sort()

  async function seed(key: string, author: Person, responsible: Person, extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = await db().insert(tasks).values({ title: key, authorId: ids()[author], responsibleId: ids()[responsible], dueDate: '2020-01-01', ...extra }).returning()
    seeded[key] = row!.id
    return row!
  }

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: db(), emailTransport: null })
    await app.ready()
    company = await createCompany(testDb, app)
    const parent = await seed('parent', 'm2', 'e3')
    await seed('child', 'e3', 'e1', { parentId: parent.id })
    await seed('sibling', 'm2', 'e3', { parentId: parent.id })
    const observed = await seed('observed-parent', 'm2', 'e3')
    await seed('observed-child', 'm2', 'e3', { parentId: observed.id })
    await db().insert(taskObservers).values({ taskId: observed.id, userId: ids().e1 })
    const common = await seed('common', 'm1', 'e2')
    await db().insert(taskCoexecutors).values({ taskId: common.id, userId: ids().e1 })
    await seed('self', 'e1', 'e1')
    await seed('review-authored', 'e1', 'e3', { status: 'review' })
    await seed('review-executed', 'e3', 'e1', { status: 'review' })
    await seed('old-done', 'e3', 'e1', { status: 'done', completedAt: new Date('2020-01-02T00:00:00Z') })
    await seed('cancelled', 'e3', 'e1', { status: 'done', cancelled: true, completedAt: new Date('2020-01-02T00:00:00Z') })
    await seed('disabled-executor', 'e1', 'x')
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  }, 60_000)

  it('requires auth and validates state, UUIDs, unknown IDs and strict input', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/employee-tasks/read', payload: {} })).statusCode).toBe(401)
    for (const input of [{ state: 'open' }, { employeeIds: ['invalid'] }, { unexpected: true }]) expect((await read('e1', input)).statusCode).toBe(400)
    expect((await read('e1', { employeeIds: [ids().e1, randomUUID()] })).statusCode).toBe(404)
  })

  it('defaults to active, supports all directory users including disabled, and never counts an observer as executor', async () => {
    const response = await read('e1')
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const result = response.json<EmployeeTasksReadResponse>()
    expect(result.state).toBe('active')
    expect(result.employees.map((row) => row.employeeId).sort()).toEqual(Object.values(ids()).sort())
    const employee = result.employees.find((row) => row.employeeId === ids().e1)!
    expect(employee.taskIds.common).toEqual([seeded.common])
    expect(employee.taskIds.selfAssigned).toEqual([seeded.self])
    expect(employee.taskIds.assigned).toEqual([seeded.child])
    expect(employee.summary).toEqual({ active: 3, review: 1, done: 1, cancelled: 1, overdue: 3 })
    expect(taskIds(employee)).not.toContain(seeded['observed-parent'])
    expect(result.employees.find((row) => row.employeeId === ids().x)!.summary.active).toBe(1)
  })

  it('accepts uppercase existing UUIDs, deduplicates mixed-case IDs and still rejects unknown valid UUIDs', async () => {
    const canonical = (await read('e1', { employeeIds: [ids().e1] })).json<EmployeeTasksReadResponse>()
    const uppercase = await read('e1', { employeeIds: [ids().e1.toUpperCase()] })
    expect(uppercase.statusCode).toBe(200)
    expect(uppercase.json<EmployeeTasksReadResponse>()).toEqual(canonical)
    const mixed = await read('e1', { employeeIds: [ids().e1.toUpperCase(), ids().e1, ids().e1.toUpperCase()] })
    expect(mixed.statusCode).toBe(200)
    const result = mixed.json<EmployeeTasksReadResponse>()
    expect(result).toEqual(canonical)
    expect(result.employees).toHaveLength(1)
    expect(result.employees[0]!.employeeId).toBe(ids().e1)
    expect((await read('e1', { employeeIds: [ids().e1.toUpperCase(), randomUUID().toUpperCase()] })).statusCode).toBe(404)
  })

  it('uses complete family policy without leaking hidden siblings or an observed task family', async () => {
    const result = (await read('e1')).json<EmployeeTasksReadResponse>()
    const team = taskIds(result.team)
    expect(team).toContain(seeded.parent)
    expect(team).toContain(seeded['observed-parent'])
    expect(team).not.toContain(seeded.sibling)
    expect(team).not.toContain(seeded['observed-child'])
  })

  it('preserves old done tasks, separates review/cancelled, and keeps global personal counters independent of the slice/state', async () => {
    for (const [state, key] of [['review', 'review-executed'], ['done', 'old-done'], ['cancelled', 'cancelled']] as const) {
      const result = (await read('e1', { employeeIds: [ids().e1], state })).json<EmployeeTasksReadResponse>()
      expect(taskIds(result.team)).toEqual([seeded[key]])
      expect(result.personal.reviewTaskIds).toEqual([seeded['review-authored']])
      expect(result.personal.activeTaskIds.sort()).toEqual([seeded.child, seeded.common, seeded.self, seeded['disabled-executor']].sort())
    }
    const empty = (await read('e1', { employeeIds: [], state: 'done' })).json<EmployeeTasksReadResponse>()
    expect(empty.employees).toEqual([])
    expect(empty.team.summary.active).toBe(0)
    expect(empty.personal.reviewTaskIds).toEqual([seeded['review-authored']])
  })

  it('counts shared team tasks once and uses the unchanged public weekly rating', async () => {
    const result = (await read('o', { employeeIds: [ids().e1, ids().e2] })).json<EmployeeTasksReadResponse>()
    expect(result.employees.map((row) => row.summary.active)).toEqual([3, 1])
    expect(result.team.summary.active).toBe(3)
    const rating = await loadRating(db(), 'week', undefined, new Date())
    for (const row of result.employees) {
      const expected = rating.rows.find((ranked) => ranked.userId === row.employeeId)
      expect(row.weeklyRating).toEqual(expected ? { score: expected.points, place: expected.place } : null)
      expect(Object.keys(row).sort()).toEqual(['employeeId', 'summary', 'taskIds', 'weeklyRating'])
    }
  })

  it('matches canonical canSee for every active viewer, including outside-tree rights', async () => {
    await grantPerson(db(), ids().l2, { see_all_tasks: true })
    const all = await loadBareTasks(db())
    const byId = new Map(all.map((task) => [task.id, task]))
    const org = await loadOrg(db())
    for (const who of PEOPLE.filter((person) => person !== 'x')) {
      const actor = (await loadActors(db(), [ids()[who]])).get(ids()[who])!
      const visible = all.filter((task) => canSee(actor, task, contextFrom(task, byId, all.filter((child) => child.parentId === task.id), org)))
      const result = (await read(who)).json<EmployeeTasksReadResponse>()
      const expected = buildEmployeeTasksModel(visible, result.employees.map((row) => row.employeeId), actor.id)
      expect(result.team, who).toEqual(expected.team)
      expect(result.personal, who).toEqual(expected.personal)
      const rated: Task[] = visible.filter((task) => task.status === 'new' || task.status === 'in_progress')
      expect(taskIds(result.team), who).toEqual(rated.map((task) => task.id).sort())
    }
    await grantPerson(db(), ids().l2, {})
  })

  it('rejects a captured browser actor after revocation committed before the snapshot starts', async () => {
    const fresh = (await loadActors(db(), [ids().z])).get(ids().z)!
    const captured = { ...fresh, sessionId: company.sessionIds.z! }
    await db().delete(sessions).where(eq(sessions.id, captured.sessionId))
    await expect(readEmployeeTasks(db(), captured, { state: 'active' }, NOW)).rejects.toMatchObject({ status: 401 })
  })

  it('drops captured rights downgraded before the snapshot starts', async () => {
    await grantPerson(db(), ids().l2, { see_all_tasks: true })
    const captured = (await loadActors(db(), [ids().l2])).get(ids().l2)!
    await grantPerson(db(), ids().l2, {})
    const result = await readEmployeeTasks(db(), captured, { state: 'active' }, NOW)
    expect(taskIds(result.team)).not.toContain(seeded['observed-parent'])
    expect(taskIds(result.team)).not.toContain(seeded.sibling)
  })

  it('keeps task rows in the same snapshot when a later update commits between directory and task reads', async () => {
    const row = await seed('snapshot', 'e1', 'e1')
    const original = orgProjection.loadUserDtos
    const gate = vi.spyOn(orgProjection, 'loadUserDtos').mockImplementationOnce(async (conn, rows) => {
      const people = await original(conn, rows)
      const settings = await conn.execute<{ isolation: string; readOnly: string }>(sql`SELECT
        current_setting('transaction_isolation') AS isolation,
        current_setting('transaction_read_only') AS "readOnly"`)
      expect(settings.rows[0]).toEqual({ isolation: 'repeatable read', readOnly: 'on' })
      // Separate connection: the change really commits while the API transaction is in flight.
      await db().update(tasks).set({ status: 'done', completedAt: NOW }).where(eq(tasks.id, row.id))
      return people
    })
    try {
      const actor = (await loadActors(db(), [ids().e1])).get(ids().e1)!
      const result = await readEmployeeTasks(db(), actor, { employeeIds: [ids().e1], state: 'active' }, NOW)
      expect(taskIds(result.team)).toContain(row.id)
      expect((await db().select({ status: tasks.status }).from(tasks).where(eq(tasks.id, row.id)))[0]!.status).toBe('done')
    } finally { gate.mockRestore() }
  })
})
