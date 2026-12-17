import { buildOrg, canSee, type Actor, type Task, type WorkspaceDto } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { taskCoexecutors, tasks } from '../../db/schema'
import { createCompany, PEOPLE, type Company, type Person } from '../../test/company'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { contextFrom } from '../tasks/repository'

// The access rules end to end: the SQL prefilter and the endpoints agree with policy.canSee for
// everyone in the test company.
describe.skipIf(!TEST_DATABASE_URL)('visibility in the company tree', { timeout: 30_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company
  const taskIds: Record<string, string> = {}

  async function insertTask(key: string, author: Person, responsible: Person, opts: { coexecutors?: Person[]; parent?: string } = {}) {
    const [row] = await testDb.db
      .insert(tasks)
      .values({
        title: key,
        authorId: company.ids[author],
        responsibleId: company.ids[responsible],
        parentId: opts.parent ? taskIds[opts.parent] : null,
        dueDate: '2026-12-01',
      })
      .returning({ id: tasks.id })
    taskIds[key] = row!.id
    for (const who of opts.coexecutors ?? []) {
      await testDb.db.insert(taskCoexecutors).values({ taskId: row!.id, userId: company.ids[who] })
    }
  }

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
    await insertTask('D1→E1', 'd1', 'e1')
    await insertTask('E3→E1', 'e3', 'e1')
    await insertTask('O→D1+E3', 'o', 'd1', { coexecutors: ['e3'] })
    await insertTask('X→X', 'x', 'x')
    await insertTask('Z→Z', 'z', 'z')
    await insertTask('M2→ADM', 'm2', 'adm')
    await insertTask('P', 'd1', 'm1')
    await insertTask('S', 'm1', 'e3', { parent: 'P' })
    await insertTask('S2', 'm1', 'e1', { parent: 'P' })
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const titlesOf = (workspace: WorkspaceDto) => workspace.tasks.map((t) => t.title).sort()
  const workspaceOf = async (who: Person) => (await company.call(who, 'GET', '/api/workspace')).json<WorkspaceDto>()

  it('the server shows everyone exactly what canSee allows', async () => {
    const all = await workspaceOf('o')
    expect(all.tasks).toHaveLength(9)
    const org = buildOrg(all.users)
    const byId = new Map(all.tasks.map((t) => [t.id, t]))
    const childrenOf = (task: Task) => all.tasks.filter((t) => t.parentId === task.id)
    for (const who of PEOPLE.filter((p) => p !== 'x')) {
      const me = all.users.find((u) => u.id === company.ids[who])!
      const actor: Actor = { id: me.id, role: me.role, isAdmin: me.isAdmin }
      const expected = all.tasks
        .filter((task) => canSee(actor, task, contextFrom(task, byId, childrenOf(task), org)))
        .map((t) => t.title)
        .sort()
      expect(titlesOf(await workspaceOf(who)), who).toEqual(expected)
    }
  })

  it.each<[Person, string[]]>([
    ['d1', ['D1→E1', 'E3→E1', 'O→D1+E3', 'P', 'S', 'S2', 'X→X']],
    ['d2', ['E3→E1', 'M2→ADM', 'O→D1+E3', 'P', 'S']],
    ['m1', ['D1→E1', 'E3→E1', 'P', 'S', 'S2', 'X→X']],
    ['e1', ['D1→E1', 'E3→E1', 'P', 'S2']],
    ['e2', []],
    ['l2', []],
    ['z', ['Z→Z']],
    ['adm', ['D1→E1', 'E3→E1', 'M2→ADM', 'O→D1+E3', 'P', 'S', 'S2', 'X→X', 'Z→Z']],
  ])('%s sees the expected tasks', async (who, titles) => {
    expect(titlesOf(await workspaceOf(who))).toEqual([...titles].sort())
  })

  it('an invisible task, its chat and its files answer 404', async () => {
    const id = taskIds['D1→E1']!
    expect((await company.call('d2', 'GET', `/api/tasks/${id}`)).statusCode).toBe(404)
    expect((await company.call('d2', 'GET', `/api/chats/${id}/messages`)).statusCode).toBe(404)
    expect((await company.call('d2', 'GET', `/api/tasks/${id}/attachments`)).statusCode).toBe(404)
    expect((await company.call('m1', 'GET', `/api/tasks/${id}`)).statusCode).toBe(200)
  })

  it('tasks go to your level or lower, never upwards', async () => {
    const create = (who: Person, responsible: Person) =>
      company.call(who, 'POST', '/api/tasks', { title: `${who}→${responsible}`, dueDate: '2026-12-01', responsibleId: company.ids[responsible] })
    expect((await create('e1', 'e3')).statusCode).toBe(201)
    expect((await create('e1', 'm1')).statusCode).toBe(403)
    expect((await create('d1', 'd2')).statusCode).toBe(201)
    expect((await create('d1', 'o')).statusCode).toBe(403)
    expect((await create('o', 'd1')).statusCode).toBe(201)
    expect((await create('d1', 'x')).statusCode).toBe(400)
  })
})
