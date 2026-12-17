import { canSee, type HotRequestDto, type Task, type TaskSearchResponse, type WorkspaceDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import { attachments, hotRequests, messages, taskCoexecutors, tasks } from '../../db/schema'
import { createCompany, PEOPLE, type Company, type Person } from '../../test/company'
import { grantPerson, grantUnit, makeUnit, place } from '../../test/rights'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { loadOrg } from '../org/org'
import { loadActors } from '../rights/actor'
import { contextFrom, loadTasks } from './repository'

/**
 * Tasks on rights: what right 5 shows (the board, a card, the search, with the SQL filter and canSee in step),
 * «Горит» (right 9) and the answer to a request (right 11), the files of a task (right 11), «Напомнить» (right 11).
 * The company of test/company.ts; `l2` is the one whose rights change.
 */
describe.skipIf(!TEST_DATABASE_URL)('tasks on administrator rights', { timeout: 60_000 }, () => {
  let testDb: TestDb
  let app: FastifyInstance
  let company: Company

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test' }), { db: testDb.db })
    await app.ready()
    company = await createCompany(testDb, app)
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    testDb?.pool.on('error', () => {})
    await testDb?.drop()
  }, 60_000)

  const ids = () => company.ids
  const db = () => testDb.db

  async function insertTask(author: Person, responsible: Person, extra: Partial<typeof tasks.$inferInsert> = {}) {
    const [row] = await db()
      .insert(tasks)
      .values({ title: `${author}→${responsible}`, authorId: ids()[author], responsibleId: ids()[responsible], dueDate: '2099-01-14', ...extra })
      .returning()
    return row!
  }

  describe('right 5: who sees which tasks', () => {
    let seeds: Record<string, Task['id']>

    beforeAll(async () => {
      const t1 = await insertTask('o', 'd1')
      const t2 = await insertTask('d1', 'm1')
      const s2 = await insertTask('m1', 'e1', { parentId: t2.id })
      const t3 = await insertTask('m2', 'e3')
      const s3 = await insertTask('e3', 'adm', { parentId: t3.id })
      const t4 = await insertTask('adm', 'z')
      await db().insert(taskCoexecutors).values({ taskId: t4.id, userId: ids().e2 })
      const t5 = await insertTask('l2', 'l2')
      seeds = { t1: t1.id, t2: t2.id, s2: s2.id, t3: t3.id, s3: s3.id, t4: t4.id, t5: t5.id }
      // Something said in a task nobody of the d1 branch has to do with.
      await db().insert(messages).values({ taskId: t3.id, authorId: ids().m2, body: 'уникальноеслововветке' })
    })

    /** What canSee, the rule itself, lets each person see among all the tasks, with their rights as the server reads them. */
    async function expectedFor(who: Person): Promise<string[]> {
      const all = await loadTasks(db())
      const byId = new Map(all.map((task) => [task.id, task]))
      const org = await loadOrg(db())
      const actor = (await loadActors(db(), [ids()[who]])).get(ids()[who])!
      return all
        .filter((task) => canSee(actor, task, contextFrom(task, byId, all.filter((child) => child.parentId === task.id), org)))
        .map((task) => task.id)
        .sort()
    }

    const boardOf = async (who: Person) =>
      (await company.call(who, 'GET', '/api/workspace')).json<WorkspaceDto>().tasks.map((task) => task.id).sort()

    it('the board is exactly what canSee says, for everyone, whatever rights they hold', async () => {
      const active = PEOPLE.filter((who) => who !== 'x')
      // Nobody holds anything: the tree alone.
      for (const who of active) expect(await boardOf(who), who).toEqual(await expectedFor(who))
      expect((await boardOf('l2')).length).toBeLessThan(7)

      // Right 5 from the person, from the department, and taken away by the person’s «нет».
      const unit = await makeUnit(db(), 'Контроль')
      await place(db(), ids().e2, { unitId: unit })
      await grantPerson(db(), ids().l2, { see_all_tasks: true })
      await grantPerson(db(), ids().e1, { see_all_tasks: true })
      await grantUnit(db(), unit, ['see_all_tasks'])
      await grantPerson(db(), ids().e3, { see_all_tasks: false })
      for (const who of active) expect(await boardOf(who), `${who} with rights`).toEqual(await expectedFor(who))
      const everything = (await loadTasks(db())).map((task) => task.id).sort()
      for (const who of ['l2', 'e1', 'e2', 'o', 'adm'] as const) expect(await boardOf(who), who).toEqual(everything)
      expect((await boardOf('e3')).length, 'a «нет» of the person over a «да» they never had').toBeLessThan(everything.length)

      await grantPerson(db(), ids().l2, {})
      await grantPerson(db(), ids().e1, {})
      await grantUnit(db(), unit, [])
      await grantPerson(db(), ids().e3, {})
      for (const who of active) expect(await boardOf(who), `${who} without rights`).toEqual(await expectedFor(who))
    })

    it('the card, the search of the chats and the unread count follow the same right', async () => {
      const search = async (who: Person) => (await company.call(who, 'GET', '/api/tasks/search?q=уникальноеслововветке')).json<TaskSearchResponse>().taskIds
      expect((await company.call('l2', 'GET', `/api/tasks/${seeds.t3}`)).statusCode).toBe(404)
      expect(await search('l2')).toEqual([])
      expect(await search('m2')).toEqual([seeds.t3])
      await grantPerson(db(), ids().l2, { see_all_tasks: true })
      expect((await company.call('l2', 'GET', `/api/tasks/${seeds.t3}`)).statusCode).toBe(200)
      expect(await search('l2')).toEqual([seeds.t3])
      const unread = (await company.call('l2', 'GET', '/api/chats/unread')).json<{ tasks: Record<string, number> }>()
      expect(Object.keys(unread.tasks)).toContain(seeds.t3)
      await grantPerson(db(), ids().l2, {})
      expect((await company.call('l2', 'GET', `/api/tasks/${seeds.t3}`)).statusCode).toBe(404)
      expect(await search('l2')).toEqual([])
      expect(Object.keys((await company.call('l2', 'GET', '/api/chats/unread')).json<{ tasks: Record<string, number> }>().tasks)).not.toContain(seeds.t3)
    })
  })

  describe('«Горит»: right 9 sets it, right 11 answers for the author', () => {
    let holder: Task
    let asking: Task

    beforeEach(async () => {
      await grantPerson(db(), ids().l2, {})
      await grantPerson(db(), ids().d2, {})
      await grantPerson(db(), ids().m1, {})
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
      await db().update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
      // m2 has e3 on a hot task; l2 asks for «Горит» on their own task for the same person.
      const made = await company.call('m2', 'POST', '/api/tasks', { title: 'Горящая', dueDate: '2099-01-14', responsibleId: ids().e3, priority: 'hot' })
      expect(made.statusCode, made.body).toBe(201)
      holder = made.json<Task>()
      const second = await company.call('l2', 'POST', '/api/tasks', { title: 'Нужен огонь', dueDate: '2099-01-14', responsibleId: ids().e3, priority: 'high' })
      expect(second.statusCode, second.body).toBe(201)
      asking = second.json<Task>()
    })

    const priorityOf = async (id: string) => (await db().select().from(tasks).where(eq(tasks.id, id)))[0]!.priority
    const ask = () => company.call('l2', 'POST', `/api/tasks/${asking.id}/hot-request`, {})
    const makeHot = (replaceHot?: boolean) => company.call('l2', 'PATCH', `/api/tasks/${asking.id}`, { priority: 'hot', ...(replaceHot ? { replaceHot } : {}) })

    it('a task the person cannot see cannot be replaced at once, whatever the right: the author is asked', async () => {
      await grantPerson(db(), ids().l2, { set_hot: true })
      const refused = await makeHot()
      expect(refused.statusCode).toBe(409)
      expect(refused.json()).toMatchObject({ error: 'hot_limit', conflictingTaskId: holder.id, conflictingTaskAuthorId: ids().m2 })
      expect(refused.json()).not.toHaveProperty('conflictingTaskTitle')
      expect((await makeHot(true)).statusCode, 'replace_hot on a task not seen').toBe(403)
      expect(await priorityOf(holder.id)).toBe('hot')
      const requested = await ask()
      expect(requested.statusCode, requested.body).toBe(201)
      expect(requested.json<HotRequestDto>()).toMatchObject({ taskId: asking.id, holderTaskId: holder.id, state: 'pending' })
    })

    it('with right 9 on a task they see, the person takes «Горит» at once and has no request to make', async () => {
      await grantPerson(db(), ids().l2, { set_hot: true, see_all_tasks: true })
      const refused = await ask()
      expect(refused.statusCode).toBe(400)
      expect(refused.json().message).toContain('Просить не нужно')
      const replaced = await makeHot(true)
      expect(replaced.statusCode, replaced.body).toBe(200)
      expect(await priorityOf(asking.id)).toBe('hot')
      expect(await priorityOf(holder.id)).toBe('high')
    })

    it('seeing the task is not enough: without right 9 or 11 the request is the way, and the refusal says who can', async () => {
      await grantPerson(db(), ids().l2, { see_all_tasks: true })
      const limit = await makeHot()
      expect(limit.json()).toMatchObject({ error: 'hot_limit', conflictingTaskTitle: 'Горящая' })
      const replace = await makeHot(true)
      expect(replace.statusCode).toBe(403)
      expect(replace.json().message).toContain('сотрудник с правом на «Горит»')
      expect((await ask()).statusCode).toBe(201)
    })

    it('right 11 answers for the author of the hot task — on a task it sees; right 9 does not answer, nor does a stranger', async () => {
      const decide = (who: Person, requestId: string, approve = true) =>
        company.call(who, 'POST', `/api/hot-requests/${requestId}/decide`, { approve })
      const request = async () => {
        await db().update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
        const response = await ask()
        expect(response.statusCode, response.body).toBe(201)
        return response.json<HotRequestDto>().id
      }

      await grantPerson(db(), ids().d2, { set_hot: true })
      const denied = await decide('d2', await request())
      expect(denied.statusCode, 'right 9 sets «Горит», it does not answer for the author').toBe(403)
      expect(denied.json().message).toContain('право')

      // m1 holds right 11 but does not see a task of the d2 branch: the task is not there for them.
      await grantPerson(db(), ids().m1, { edit_tasks: true })
      expect((await decide('m1', await request())).statusCode).toBe(404)
      expect(await priorityOf(holder.id)).toBe('hot')

      await grantPerson(db(), ids().d2, { edit_tasks: true })
      const approved = await decide('d2', await request())
      expect(approved.statusCode, approved.body).toBe(200)
      expect(await priorityOf(asking.id)).toBe('hot')
      expect(await priorityOf(holder.id)).toBe('high')

      // The author and the owner answer as before (one «Горит» per person: the asking task goes down first).
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.id, asking.id))
      await db().update(tasks).set({ priority: 'hot' }).where(eq(tasks.id, holder.id))
      expect((await decide('m2', await request(), false)).statusCode).toBe(200)
      await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.id, asking.id))
      await db().update(tasks).set({ priority: 'hot' }).where(eq(tasks.id, holder.id))
      expect((await decide('o', await request(), false)).statusCode).toBe(200)
    })
  })

  describe('right 11: the task as the owner’s', () => {
    /** A task of m1 for e1 where l2 is a coexecutor: visible to l2, not theirs. */
    async function shared() {
      const made = await company.call('m1', 'POST', '/api/tasks', {
        title: 'Общая', dueDate: '2099-01-14', responsibleId: ids().e1, coexecutorIds: [ids().l2],
      })
      expect(made.statusCode, made.body).toBe(201)
      return made.json<Task>()
    }

    it('deletes the file of a task the person sees, as the owner would; the uploader and the author could already', async () => {
      const task = await shared()
      const file = async (uploader: Person) => {
        const [row] = await db()
          .insert(attachments)
          .values({ taskId: task.id, storageKey: `tasks/${task.id}/${Math.random()}`, fileName: 'акт.pdf', sizeBytes: 1, mime: 'application/pdf', uploadedBy: ids()[uploader] })
          .returning()
        return row!.id
      }
      const remove = (who: Person, id: string) => company.call(who, 'DELETE', `/api/attachments/${id}`)

      const first = await file('e1')
      const refused = await remove('l2', first)
      expect(refused.statusCode).toBe(403)
      expect(refused.json().message).toContain('право')
      await grantPerson(db(), ids().l2, { edit_tasks: true })
      expect((await remove('l2', first)).statusCode).toBe(204)
      await grantPerson(db(), ids().l2, { set_hot: true, see_all_tasks: true })
      expect((await remove('l2', await file('e1'))).statusCode, 'rights 9 and 5 do not delete files').toBe(403)
      await grantPerson(db(), ids().l2, {})
      expect((await remove('e1', await file('e1'))).statusCode, 'the uploader').toBe(204)
      expect((await remove('m1', await file('e1'))).statusCode, 'the author').toBe(204)
      expect((await remove('o', await file('e1'))).statusCode, 'the owner').toBe(204)

      // A holder of right 11 who does not see the task does not find its file.
      await grantPerson(db(), ids().d2, { edit_tasks: true })
      expect((await remove('d2', await file('e1'))).statusCode).toBe(404)
      await grantPerson(db(), ids().d2, {})
    })

    it('reminds the responsible about a task they see, as the author does', async () => {
      const task = await shared()
      expect((await company.call('l2', 'POST', `/api/tasks/${task.id}/ping`)).statusCode).toBe(403)
      await grantPerson(db(), ids().l2, { edit_tasks: true })
      expect((await company.call('l2', 'POST', `/api/tasks/${task.id}/ping`)).statusCode).toBe(204)
      await grantPerson(db(), ids().l2, { set_hot: true })
      const second = await shared()
      expect((await company.call('l2', 'POST', `/api/tasks/${second.id}/ping`)).statusCode, 'right 9 does not remind').toBe(403)
      await grantPerson(db(), ids().l2, {})
    })

    it('retains editing and cancellation while right 11 never substitutes for submission or reopening', async () => {
      const task = await shared()
      const patch = (payload: object) => company.call('l2', 'PATCH', `/api/tasks/${task.id}`, payload)
      const transition = (payload: object) => company.call('l2', 'POST', `/api/tasks/${task.id}/transition`, payload)
      expect((await patch({ title: 'Чужая' })).statusCode).toBe(403)
      expect((await patch({ dueDate: '2099-02-14' })).statusCode).toBe(403)
      expect((await transition({ to: 'done', cancelled: true, comment: 'не нужна' })).statusCode).toBe(403)

      await grantPerson(db(), ids().l2, { edit_tasks: true })
      expect((await patch({ title: 'Переименована', dueDate: '2099-02-14' })).statusCode).toBe(200)
      const sub = await company.call('l2', 'POST', '/api/tasks', { title: 'Подзадача', dueDate: '2099-02-14', responsibleId: ids().e1, parentId: task.id })
      expect(sub.statusCode, sub.body).toBe(201)
      const open = await transition({ to: 'done' })
      expect(open.statusCode, 'only the responsible submits').toBe(403)
      expect(open.json().error).toBe('forbidden')
      expect((await transition({ to: 'done', withSubtasks: true })).statusCode).toBe(403)
      expect((await transition({ to: 'done', cancelled: true, comment: 'Не требуется' })).statusCode).toBe(200)
      expect((await transition({ to: 'in_progress', comment: 'вернул' })).statusCode, 'right 11 does not reopen').toBe(403)
      expect((await company.call('m1', 'POST', `/api/tasks/${task.id}/transition`, { to: 'in_progress', comment: 'вернул автор' })).statusCode).toBe(200)

      await grantPerson(db(), ids().l2, {})
      expect((await patch({ title: 'Снова чужая' })).statusCode).toBe(403)
      expect((await transition({ to: 'done', cancelled: true, comment: 'нет' })).statusCode).toBe(403)
    })
  })

  it('answers a text the database refuses — a NUL character in a title or a message — with 400, not 500, and writes nothing', async () => {
    const bad = 'Скл\u0000ад'
    const tasksBefore = (await db().select({ id: tasks.id }).from(tasks)).length
    const made = await company.call('m1', 'POST', '/api/tasks', { title: bad, dueDate: '2099-01-14', responsibleId: ids().e1 })
    expect(made.statusCode, made.body).toBe(400)
    expect(made.json()).toMatchObject({ error: 'validation', message: 'В тексте есть недопустимый символ' })
    expect((await db().select({ id: tasks.id }).from(tasks)).length, 'no task was made').toBe(tasksBefore)

    const task = await company.call('m1', 'POST', '/api/tasks', { title: 'Обычная', dueDate: '2099-01-14', responsibleId: ids().e1 })
    expect(task.statusCode, task.body).toBe(201)
    const id = task.json<Task>().id
    const renamed = await company.call('m1', 'PATCH', `/api/tasks/${id}`, { title: bad })
    expect(renamed.statusCode, renamed.body).toBe(400)
    expect(renamed.json().error).toBe('validation')
    const said = await company.call('m1', 'POST', `/api/chats/${id}/messages`, { body: 'привет\u0000' })
    expect(said.statusCode, said.body).toBe(400)
    expect((await db().select().from(tasks).where(eq(tasks.id, id)))[0]!.title).toBe('Обычная')
  })
})
