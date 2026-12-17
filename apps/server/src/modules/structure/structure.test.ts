import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CreateTaskInput, TaskSearchQuery, type Actor, type HeadAssignmentsInput } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../app'
import { loadConfig } from '../../config'
import type { RequestActor } from '../../http/session'
import { adminJournal, divisions, messages, offices, taskEvents, tasks, units, userDivisions, users } from '../../db/schema'
import { createCompany, type Company } from '../../test/company'
import { holdLock, observed, waitForLockWaiters } from '../../test/races'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../../test/test-db'
import { barrier, createDbProbe, pgCode, reached } from '../../test/transaction-probe'
import { loadDirectory } from '../org/org'
import { loadActors } from '../rights/actor'
import { TaskService } from '../tasks/service'
import { confirmHeads, previewHeads } from './service'

const URL_ROOT = 'http://localhost:3550'
const payload = (name = 'Тестовая задача', extra: object = {}) => ({ title: name, dueDate: '2099-12-20', ...extra })
const requestPerson = (login: string, extra: object = {}) => ({ login, firstName: 'Новый', lastName: 'Тестовый', ...extra })

describe.skipIf(!TEST_DATABASE_URL)('structure workflows on private Postgres5433', { timeout: 60_000 }, () => {
  let testDb: TestDb, app: FastifyInstance, company: Company, databaseName: string
  let sequence = 0
  beforeAll(async () => {
    testDb = await createTestDb()
    databaseName = new URL(testDb.pool.options.connectionString!).pathname.slice(1)
    expect(databaseName).toMatch(/^tasks_test_[a-f0-9]{12}$/)
    app = buildApp(loadConfig({ NODE_ENV: 'test', PUBLIC_URL: URL_ROOT, DATABASE_URL: testDb.pool.options.connectionString }), { db: testDb.db, schedule: false })
    await app.ready()
  })
  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
    if (databaseName && process.env.COMPANY_AUDIT_DIR) {
      const admin = new pg.Client({ connectionString: TEST_DATABASE_URL })
      await admin.connect()
      try {
        const remaining = (await admin.query('select datname from pg_database where datname=$1', [databaseName])).rows
        expect(remaining).toEqual([])
        mkdirSync(process.env.COMPANY_AUDIT_DIR, { recursive: true })
        writeFileSync(join(process.env.COMPANY_AUDIT_DIR, 'structure-db-proof.json'), JSON.stringify({ created: [databaseName], remaining }, null, 2))
      } finally { await admin.end() }
    }
  })
  beforeEach(async () => {
    await testDb.pool.query('TRUNCATE users, units, offices, divisions CASCADE')
    company = await createCompany(testDb, app)
  })
  const ids = () => company.ids
  const actor = async (who: keyof Company['ids']): Promise<RequestActor> => ({ ...(await loadActors(testDb.db, [ids()[who]])).get(ids()[who])!, sessionId: company.sessionIds[who]! })
  const row = async (id: string) => (await testDb.db.select().from(users).where(eq(users.id, id)))[0]!
  const journal = () => testDb.db.select().from(adminJournal)
  const grant = async (who: keyof Company['ids'], rights: object) => testDb.db.update(users).set({ adminRights: rights }).where(eq(users.id, ids()[who]))
  async function unit(people: (keyof Company['ids'])[] = []) {
    const [unit] = await testDb.db.insert(units).values({ name: `Отдел${++sequence}` }).returning()
    for (const person of people) await testDb.db.update(users).set({ unitId: unit!.id }).where(eq(users.id, ids()[person]))
    return unit!
  }
  async function division(name = `Направление${++sequence}`) {
    const response = await company.call('o', 'POST', '/api/divisions', { name })
    expect(response.statusCode, response.body).toBe(201)
    return response.json<{ id: string; name: string }>()
  }
  const headPlan = (unitId: string, headUserId: string | null): HeadAssignmentsInput => ({ assignments: [{ unitId, headUserId }] })
  async function assign(plan: HeadAssignmentsInput) {
    const preview = await company.call('o', 'POST', '/api/admin/structure/heads/preview', plan)
    expect(preview.statusCode, preview.body).toBe(200)
    const result = await company.call('o', 'POST', '/api/admin/structure/heads/confirm', { plan, previewToken: preview.json().previewToken })
    expect(result.statusCode, result.body).toBe(204)
    return preview.json()
  }
  const invite = (login: string, extra: object = {}) => company.call('o', 'POST', '/api/users', requestPerson(login, { managerId: ids().m1, ...extra }))

  it('CRUD keeps explicit dependencies/history; normalized duplicates409; all does not pin empty divisions', async () => {
    expect((await company.call('e1', 'POST', '/api/divisions', { name: 'Нет' })).statusCode).toBe(403)
    await grant('e1', { manage_units: true })
    const projectA = await company.call('e1', 'POST', '/api/divisions', { name: '  Проект\u00a0 Альфа  ' })
    expect(projectA.statusCode, projectA.body).toBe(201)
    const id = projectA.json().id
    expect((await company.call('adm', 'POST', '/api/divisions', { name: 'проект альфа' })).statusCode).toBe(409)
    const empty = await division()
    await unit(['e1']) // default all is not an explicit dependency
    await testDb.db.update(users).set({ divisionScope: 'all' }).where(eq(users.id, ids().e2))
    expect((await company.call('e1', 'DELETE', `/api/divisions/${empty.id}`)).statusCode).toBe(204)
    const office = (await testDb.db.insert(offices).values({ name: 'Общий офис' }).returning())[0]!
    const projectB = await division('Проект Бета')
    const officeInput = { address: 'Примерная,1', divisionIds: [id, projectB.id] }
    expect((await company.call('e1', 'PUT', `/api/offices/${office.id}/structure`, officeInput)).statusCode).toBe(200)
    expect((await company.call('e1', 'PUT', `/api/offices/${office.id}/structure`, { ...officeInput, divisionIds: [id, id] })).statusCode).toBe(400)
    expect((await company.call('e1', 'DELETE', `/api/divisions/${id}`)).statusCode).toBe(409)
    const activeRename = await company.call('e1', 'PATCH', `/api/divisions/${id}`, { name: 'Проект Альфа активное новое имя' })
    expect(activeRename.statusCode, activeRename.body).toBe(200)
    expect(activeRename.json().officeIds).toEqual([office.id])
    const archived = await company.call('e1', 'POST', `/api/divisions/${id}/archive`, { archived: true })
    expect(archived.json().dependencies).toMatchObject({ officeIds: [office.id], taskCount: 0 })
    const renamed = await company.call('e1', 'PATCH', `/api/divisions/${id}`, { name: 'Проект Альфа новое имя' })
    expect(renamed.statusCode, renamed.body).toBe(200)
    expect(renamed.json().officeIds).toEqual([office.id])
    expect((await company.call('e1', 'PUT', `/api/offices/${office.id}/structure`, { ...officeInput, address: 'Примерная,1,офис2' })).statusCode).toBe(200)
    const other = (await testDb.db.insert(offices).values({ name: 'Другой' }).returning())[0]!
    expect((await company.call('e1', 'PUT', `/api/offices/${other.id}/structure`, { address: null, divisionIds: [id] })).statusCode).toBe(409)
    const dependencies = (await company.call('e1', 'GET', `/api/divisions/${id}/dependencies`)).json()
    expect(dependencies).not.toHaveProperty('taskIds')
    expect((await journal()).some((entry) => entry.action === 'division_archived')).toBe(true)
  })

  it('membership persists through invitation/me/update; placement guards and personal false remain', async () => {
    const projectA = await division(), projectC = await division()
    const selected = { divisionScope: 'selected', divisionIds: [projectA.id, projectC.id].sort() }
    const invited = await invite(`invite${++sequence}`, selected)
    expect(invited.statusCode, invited.body).toBe(201)
    expect(invited.json().user).toMatchObject(selected)
    expect((await company.call('e1', 'PATCH', `/api/users/${ids().e1}`, selected)).statusCode).toBe(403)
    expect((await company.call('e1', 'PATCH', `/api/users/${ids().e3}`, selected)).statusCode).toBe(403)
    await grant('e1', { set_structure: true, set_hot: false })
    expect((await company.call('e1', 'PATCH', `/api/users/${ids().o}`, selected)).statusCode).toBe(403)
    expect((await company.call('e1', 'PATCH', `/api/users/${ids().e3}`, selected)).statusCode).toBe(200)
    expect((await company.call('m1', 'PATCH', `/api/users/${ids().e2}`, selected)).statusCode).toBe(200)
    expect((await company.call('m1', 'PATCH', `/api/users/${ids().e2}`, { divisionScope: 'selected', divisionIds: [] })).statusCode).toBe(400)
    await company.call('o', 'PATCH', `/api/users/${ids().e1}`, selected)
    expect((await row(ids().e1)).adminRights).toEqual({ set_structure: true, set_hot: false })
    expect((await company.call('e1', 'GET', '/api/auth/me')).json().me).toMatchObject(selected)
    await company.call('o', 'POST', `/api/divisions/${projectA.id}/archive`, { archived: true })
    expect((await company.call('o', 'PATCH', `/api/users/${ids().e1}`, { ...selected, jobTitle: 'Новая роль' })).statusCode).toBe(200)
    expect((await invite(`archived${++sequence}`, { divisionScope: 'selected', divisionIds: [projectA.id] })).statusCode).toBe(409)
    expect((await testDb.db.select().from(userDivisions).where(eq(userDivisions.userId, ids().e1)))).toHaveLength(2)
  })

  it('scope preview shows all/unspecified/outside people and never rewrites membership, tree or rights', async () => {
    const department = await unit(['e1', 'e2', 'm1']), projectA = await division(), projectC = await division()
    await company.call('o', 'PATCH', `/api/users/${ids().e1}`, { divisionScope: 'all', divisionIds: [] })
    await company.call('o', 'PATCH', `/api/users/${ids().e2}`, { divisionScope: 'selected', divisionIds: [projectA.id] })
    await testDb.db.update(units).set({ adminRights: { invite: true } }).where(eq(units.id, department.id))
    await grant('e2', { invite: false })
    const before = await testDb.db.select().from(users)
    const placement = { divisionScope: 'selected', divisionIds: [projectC.id] }
    const preview = await company.call('o', 'POST', `/api/units/${department.id}/divisions/preview`, placement)
    expect(preview.json().discrepancies).toEqual(expect.arrayContaining([
      expect.objectContaining({ userId: ids().e1, reason: 'all' }), expect.objectContaining({ userId: ids().e2, reason: 'outside' }), expect.objectContaining({ userId: ids().m1, reason: 'unspecified' }),
    ]))
    const result = await company.call('o', 'PUT', `/api/units/${department.id}/divisions`, { placement, previewToken: preview.json().previewToken })
    expect(result.statusCode, result.body).toBe(200)
    expect(await testDb.db.select().from(users)).toEqual(before)
    const [saved] = await testDb.db.select().from(units).where(eq(units.id, department.id))
    expect(saved!.adminRights).toEqual({ invite: true })
  })

  it('one head of two units moves only required roots, includes mixed descendants, preserves internal links', async () => {
    const marketing = await unit(['m1', 'e1']), it = await unit(['e2'])
    const plan = { assignments: [{ unitId: marketing.id, headUserId: ids().d2 }, { unitId: it.id, headUserId: ids().d2 }] }
    const beforeM1 = await row(ids().m1)
    const preview = await assign(plan)
    expect(preview.transfers).toEqual([{ userId: ids().m1, managerId: ids().d2 }])
    expect(preview.people).toEqual(expect.arrayContaining([expect.objectContaining({ userId: ids().x, otherUnit: true }), expect.objectContaining({ userId: ids().e2, otherUnit: false })]))
    expect((await row(ids().e1)).managerId).toBe(ids().m1)
    expect((await row(ids().e2)).managerId).toBe(ids().m1)
    expect((await row(ids().m1)).unitId).toBe(beforeM1.unitId)
    const directory = await loadDirectory(testDb.db)
    expect(directory.users.find((person) => person.id === ids().d2)!.headedUnitIds.sort()).toEqual([marketing.id, it.id].sort())
    expect(directory.units.filter((unit) => unit.headUserId === ids().d2)).toHaveLength(2)
    expect((await company.call('o', 'POST', `/api/users/${ids().d2}/disable`)).statusCode).toBe(409)
  })

  it('metadata alone grants no access; right6 may appoint self to an existing branch, cannot capture another', async () => {
    await grant('m1', { manage_units: true })
    const own = await unit(['e1'])
    const plan = headPlan(own.id, ids().m1)
    const preview = await company.call('m1', 'POST', '/api/admin/structure/heads/preview', plan)
    expect(preview.statusCode, preview.body).toBe(200)
    expect(preview.json().transfers).toEqual([])
    expect((await company.call('m1', 'POST', '/api/admin/structure/heads/confirm', { plan, previewToken: preview.json().previewToken })).statusCode).toBe(204)
    const foreign = await unit(['e3'])
    expect((await company.call('m1', 'POST', '/api/admin/structure/heads/preview', headPlan(foreign.id, ids().m1))).statusCode).toBe(403)
    await grant('m1', { manage_units: true, set_structure: true })
    expect((await company.call('m1', 'POST', '/api/admin/structure/heads/preview', headPlan(foreign.id, ids().m1))).statusCode).toBe(403)
    expect((await row(ids().e3)).managerId).toBe(ids().m2)
    const empty = await unit()
    await assign(headPlan(empty.id, ids().e2))
    expect((await company.call('o', 'POST', `/api/users/${ids().e2}/disable`)).json().error).toBe('unit_head_active')
    await assign(headPlan(empty.id, null))
    expect((await company.call('o', 'POST', `/api/users/${ids().e2}/disable`)).statusCode).toBe(200)
  })

  it('explicit transfer plan can move separate people; cycles/stronger/owner leave no partial journal', async () => {
    const department = await unit(['e1'])
    const plan = { ...headPlan(department.id, ids().d2), transfers: [{ userId: ids().e1, managerId: ids().d2 }] }
    await assign(plan)
    expect((await row(ids().m1)).managerId).toBe(ids().d1)
    const department2 = await unit(['m1'])
    const before = await journal()
    expect((await company.call('o', 'POST', '/api/admin/structure/heads/preview', { ...headPlan(department2.id, ids().e2) })).statusCode).toBe(409)
    const ownerUnit = await unit(['o'])
    expect((await company.call('o', 'POST', '/api/admin/structure/heads/preview', headPlan(ownerUnit.id, ids().e2))).statusCode).toBe(409)
    await grant('l2', { manage_units: true, set_structure: true })
    const strong = await unit(['adm'])
    expect((await company.call('l2', 'POST', '/api/admin/structure/heads/preview', headPlan(strong.id, ids().d1))).statusCode).toBe(403)
    expect(await journal()).toEqual(before)
  })

  it('stale/actor-bound previews and changed rights rollback all assignments/transfers/journal', async () => {
    const a = await unit(['e1']), b = await unit(['e2'])
    const plan = { assignments: [{ unitId: a.id, headUserId: ids().d2 }, { unitId: b.id, headUserId: ids().d2 }] }
    const preview = await previewHeads(testDb.db, await actor('o'), plan)
    await testDb.db.update(users).set({ managerId: ids().d1 }).where(eq(users.id, ids().e2))
    const before = await journal()
    await expect(confirmHeads(testDb.db, await actor('o'), plan, preview.previewToken)).rejects.toMatchObject({ status: 409, body: { error: 'stale_preview' } })
    expect(await journal()).toEqual(before)
    expect((await row(ids().e1)).managerId).toBe(ids().m1)
    expect((await testDb.db.select().from(units)).every((unit) => unit.headUserId === null)).toBe(true)
    const fresh = await previewHeads(testDb.db, await actor('o'), plan)
    await expect(confirmHeads(testDb.db, await actor('adm'), plan, fresh.previewToken)).rejects.toMatchObject({ status: 409 })
    await grant('l2', { manage_units: true, set_structure: true })
    const empty = await unit()
    const allowed = await previewHeads(testDb.db, await actor('l2'), headPlan(empty.id, ids().d2))
    await grant('l2', {})
    await expect(confirmHeads(testDb.db, await actor('l2'), headPlan(empty.id, ids().d2), allowed.previewToken)).rejects.toMatchObject({ status: 403 })
  })

  it('a database fault after transfers and the first head update rolls back every row and journal entry', async () => {
    const first = await unit(['m1', 'e1']), second = await unit(['e2'])
    const plan = { assignments: [{ unitId: first.id, headUserId: ids().d2 }, { unitId: second.id, headUserId: ids().d2 }] }
    const preview = await previewHeads(testDb.db, await actor('o'), plan)
    const last = [...plan.assignments].sort((a, b) => a.unitId.localeCompare(b.unitId)).at(-1)!.unitId
    expect(last).toMatch(/^[a-f0-9-]{36}$/)
    const beforePeople = await testDb.db.select().from(users), beforeUnits = await testDb.db.select().from(units), beforeJournal = await journal()
    await testDb.pool.query(`CREATE FUNCTION company_structure_fail_head() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id::text=TG_ARGV[0] AND NEW.head_user_id IS NOT NULL THEN
        RAISE EXCEPTION 'synthetic second head update failure' USING ERRCODE='23514';
      END IF; RETURN NEW; END $$`)
    await testDb.pool.query(`CREATE TRIGGER company_structure_fail_head BEFORE UPDATE ON units FOR EACH ROW EXECUTE FUNCTION company_structure_fail_head('${last}')`)
    try {
      await expect(confirmHeads(testDb.db, await actor('o'), plan, preview.previewToken)).rejects.toMatchObject({ cause: { code: '23514', message: 'synthetic second head update failure' } })
      expect(await testDb.db.select().from(users)).toEqual(beforePeople)
      expect(await testDb.db.select().from(units)).toEqual(beforeUnits)
      expect(await journal()).toEqual(beforeJournal)
    } finally {
      await testDb.pool.query('DROP TRIGGER company_structure_fail_head ON units')
      await testDb.pool.query('DROP FUNCTION company_structure_fail_head()')
    }
  })

  it('invite, manager/unit edits and unblock enforce every active head invariant atomically', async () => {
    const department = await unit(['e1'])
    await assign(headPlan(department.id, ids().m1))
    const before = await journal()
    expect((await invite(`outside${++sequence}`, { unitId: department.id, managerId: ids().m2 })).statusCode).toBe(409)
    expect((await company.call('o', 'PATCH', `/api/users/${ids().e1}`, { managerId: ids().m2 })).statusCode).toBe(409)
    expect((await company.call('o', 'PATCH', `/api/users/${ids().e3}`, { unitId: department.id })).statusCode).toBe(409)
    expect(await journal()).toEqual(before)
    expect((await row(ids().e1)).managerId).toBe(ids().m1)
    expect((await invite(`inside${++sequence}`, { unitId: department.id, managerId: ids().e1 })).statusCode).toBe(201)
    await testDb.db.update(users).set({ unitId: department.id, managerId: ids().m2 }).where(eq(users.id, ids().x))
    expect((await company.call('o', 'POST', `/api/users/${ids().x}/unblock`)).statusCode).toBe(409)
    expect((await row(ids().x)).disabledAt).not.toBeNull()
  })

  it('task context has explicit independent states, subtasks, archive guards, frozen policy and named history', async () => {
    const projectA = await division('Проект Альфа'), projectB = await division('Проект Бета')
    const service = new TaskService(testDb.db), owner = await actor('o')
    const made = await service.createWithSubtasks(owner, CreateTaskInput.parse(payload('Родитель', { responsibleId: ids().e1, divisionScope: 'division', divisionId: projectA.id,
      subtasks: [payload('Ребёнок', { responsibleId: ids().e1, divisionScope: 'company', divisionId: null })] })))
    expect(made.task).toMatchObject({ divisionScope: 'division', divisionId: projectA.id })
    expect(made.subtasks[0]).toMatchObject({ divisionScope: 'company', divisionId: null })
    expect((await service.update(owner, made.task.id, { responsibleId: ids().e3 })).divisionId).toBe(projectA.id)
    const updated = await service.update(owner, made.task.id, { divisionScope: 'company', divisionId: null })
    expect(updated.divisionScope).toBe('company')
    const events = await testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, made.task.id))
    expect(events.some((event) => JSON.stringify(event.payload).includes('Проект Альфа') && JSON.stringify(event.payload).includes('Общая задача компании'))).toBe(true)
    expect((await company.call('o', 'PATCH', `/api/divisions/${projectA.id}`, { name: 'Новое имя' })).statusCode).toBe(200)
    expect((await company.call('o', 'DELETE', `/api/divisions/${projectA.id}`)).statusCode).toBe(204)
    const historicalEvents = await testDb.db.select().from(taskEvents).where(eq(taskEvents.taskId, made.task.id))
    expect(historicalEvents.some((event) => JSON.stringify(event.payload).includes('Проект Альфа'))).toBe(true)
    expect((await service.details(owner, made.subtasks[0]!.id)).task.divisionScope).toBe('company')
    await expect(service.update(owner, made.task.id, { divisionScope: 'division' })).rejects.toMatchObject({ status: 400 })
    await expect(service.create(owner, CreateTaskInput.parse(payload('Missing', { responsibleId: ids().e1, divisionScope: 'division', divisionId: randomUUID() })))).rejects.toMatchObject({ status: 400 })
    const old = await service.create(owner, CreateTaskInput.parse(payload('Старая', { responsibleId: ids().e1 })))
    expect(old).toMatchObject({ divisionScope: 'unspecified', divisionId: null })
    const historical = await service.create(owner, CreateTaskInput.parse(payload('История', { responsibleId: ids().e1, divisionScope: 'division', divisionId: projectB.id })))
    await company.call('o', 'POST', `/api/divisions/${projectB.id}/archive`, { archived: true })
    expect((await service.update(owner, historical.id, { title: 'Название изменено', divisionScope: 'division', divisionId: projectB.id })).divisionId).toBe(projectB.id)
    await expect(service.update(owner, old.id, { divisionScope: 'division', divisionId: projectB.id })).rejects.toMatchObject({ status: 409 })
    await service.transition(await actor('e1'), old.id, { to: 'done' })
    const submission = (await service.details(owner, old.id)).currentSubmission
    expect(submission).toBeTruthy()
    await expect(service.review(owner, old.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
    await expect(service.update(owner, old.id, { divisionScope: 'company', divisionId: null })).rejects.toMatchObject({ status: 403 })
  })

  it('archive/context/employee filters do not broaden visibility, common is opt-in', async () => {
    const projectA = await division(), service = new TaskService(testDb.db), owner = await actor('o')
    await company.call('o', 'PATCH', `/api/users/${ids().e1}`, { divisionScope: 'all', divisionIds: [] })
    const branded = await service.create(owner, CreateTaskInput.parse(payload('Бренд', { responsibleId: ids().e1, divisionScope: 'division', divisionId: projectA.id })))
    const common = await service.create(owner, CreateTaskInput.parse(payload('Общая', { responsibleId: ids().e1, divisionScope: 'company' })))
    const hidden = await service.create(owner, CreateTaskInput.parse(payload('Скрытая', { responsibleId: ids().e3, divisionScope: 'division', divisionId: projectA.id })))
    for (const task of [branded, common, hidden]) {
      const responsible = (await loadActors(testDb.db, [task.responsibleId])).get(task.responsibleId)!
      await service.transition(responsible, task.id, { to: 'done' })
      const submission = (await service.details(owner, task.id)).currentSubmission
      expect(submission).toBeTruthy()
      await expect(service.review(owner, task.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
    }
    const page = await service.archive(await actor('e1'), { limit: 50, taskDivisionId: projectA.id })
    expect(page.tasks.map((task) => task.id)).toEqual([branded.id])
    const withCommon = await service.archive(await actor('e1'), { limit: 50, taskDivisionId: projectA.id, includeCompany: true, employeeDivisionId: projectA.id })
    expect(withCommon.tasks.map((task) => task.id).sort()).toEqual([branded.id, common.id].sort())
    expect(withCommon.tasks.some((task) => task.id === hidden.id)).toBe(false)
    for (const task of [branded, common, hidden]) await testDb.db.insert(messages).values({ taskId: task.id, authorId: ids().o, body: 'Проверка поиска подразделения' })
    const query = TaskSearchQuery.parse({ q: 'Проверка', taskDivisionId: projectA.id.toUpperCase(), employeeDivisionId: projectA.id.toUpperCase() })
    expect(query.taskDivisionId).toBe(projectA.id)
    expect((await service.search(await actor('e1'), query)).taskIds).toEqual([branded.id])
    expect((await service.search(await actor('e1'), { ...query, includeCompany: true })).taskIds.sort()).toEqual([branded.id, common.id].sort())
  })

  it('filters exact task scopes before archive pagination and chat search without broadening visibility', async () => {
    const projectA = await division('Проект Альфа'), projectB = await division('Проект Бета')
    const service = new TaskService(testDb.db), owner = await actor('o')
    // Task ownership is independent from the responsible person's membership.
    await company.call('o', 'PATCH', `/api/users/${ids().e1}`, { divisionScope: 'selected', divisionIds: [projectB.id] })
    const make = (title: string, context: object, responsibleId = ids().e1) => service.create(owner, CreateTaskInput.parse(payload(title, { responsibleId, ...context })))
    const branded = await make('Свой бренд', { divisionScope: 'division', divisionId: projectA.id })
    const commonA = await make('Общая А', { divisionScope: 'company' })
    const unknown = await make('Не указано', { divisionScope: 'unspecified' })
    const commonB = await make('Общая Б', { divisionScope: 'company' })
    const hidden = await make('Чужая общая', { divisionScope: 'company' }, ids().e3)
    const hiddenUnknown = await make('Чужая не указана', { divisionScope: 'unspecified' }, ids().e3)
    for (const task of [branded, commonA, unknown, commonB, hidden, hiddenUnknown]) {
      const responsible = (await loadActors(testDb.db, [task.responsibleId])).get(task.responsibleId)!
      await service.transition(responsible, task.id, { to: 'done' })
      const submission = (await service.details(owner, task.id)).currentSubmission
      expect(submission).toBeTruthy()
      await expect(service.review(owner, task.id, { action: 'accept', submissionEventId: submission!.eventId })).resolves.toMatchObject({ status: 'done' })
      await testDb.db.insert(messages).values({ taskId: task.id, authorId: ids().o, body: 'единыйконтекст' })
    }
    const request = async (path: string) => {
      const response = await company.call('e1', 'GET', path)
      expect(response.statusCode, response.body).toBe(200)
      return response.json()
    }
    const first = await request('/api/tasks/archive?taskDivisionScope=company&limit=1')
    expect(first.tasks.map((task: { id: string }) => task.id)).toEqual([commonB.id])
    expect(first.next).toBeTruthy()
    const second = await request(`/api/tasks/archive?taskDivisionScope=company&limit=1&before=${encodeURIComponent(first.next)}`)
    expect(second.tasks.map((task: { id: string }) => task.id)).toEqual([commonA.id])
    expect(second.next).toBeNull()
    expect((await request('/api/tasks/archive?taskDivisionScope=unspecified&limit=1')).tasks.map((task: { id: string }) => task.id)).toEqual([unknown.id])
    expect((await request(`/api/tasks/archive?taskDivisionId=${projectA.id}`)).tasks.map((task: { id: string }) => task.id)).toEqual([branded.id])
    expect((await request('/api/tasks/search?q=единыйконтекст&taskDivisionScope=company')).taskIds.sort()).toEqual([commonA.id, commonB.id].sort())
    expect((await request('/api/tasks/search?q=единыйконтекст&taskDivisionScope=unspecified')).taskIds).toEqual([unknown.id])
    expect((await request(`/api/tasks/search?q=единыйконтекст&taskDivisionId=${projectA.id}`)).taskIds).toEqual([branded.id])
    for (const query of ['taskDivisionScope=invalid', `taskDivisionScope=company&taskDivisionId=${projectA.id}`, 'taskDivisionScope=unspecified&includeCompany=true']) {
      expect((await company.call('e1', 'GET', `/api/tasks/archive?${query}`)).statusCode).toBe(400)
      expect((await company.call('e1', 'GET', `/api/tasks/search?q=единыйконтекст&${query}`)).statusCode).toBe(400)
    }
  })

  it('advisory wait rechecks task actor after a committed rights revocation', async () => {
    await grant('e1', { set_hot: true })
    const staleActor = await actor('e1'), service = new TaskService(testDb.db)
    const gate = new pg.Client({ connectionString: testDb.pool.options.connectionString })
    await gate.connect(); await gate.query('BEGIN'); await gate.query('select pg_advisory_xact_lock(2026110601)')
    let action: Promise<unknown> | undefined
    try {
      action = observed(service.create(staleActor, CreateTaskInput.parse(payload('Не должна сохраниться', { responsibleId: ids().e1, priority: 'hot' }))))
      await waitForLockWaiters(testDb, 1)
      await gate.query("update users set admin_rights='{}' where id=$1", [ids().e1])
      await gate.query('COMMIT')
      await expect(action).rejects.toMatchObject({ status: 409, body: { error: 'actor_changed' } })
      expect(await testDb.db.select().from(tasks)).toEqual([])
      expect(await testDb.db.select().from(taskEvents)).toEqual([])
    } finally { await gate.query('ROLLBACK'); await gate.end(); await action?.catch(() => {}) }
  })

  it('owner without the historical administrator flag keeps equivalent effective authority', async () => {
    const service = new TaskService(testDb.db)
    const owner = { id: ids().o, role: 'owner' } as Actor
    const made = await service.create(owner, CreateTaskInput.parse(payload('Собственник', { responsibleId: ids().e1 })))
    expect(made.authorId).toBe(ids().o)
  })

  it('archive wins after a real FK lock timeout rolls create back; retry leaves no partial writes', async () => {
    const projectA = await division(), owner = await actor('o')
    const gate = await holdLock(testDb, 'select id from users where id=$1 for update', [ids().e1])
    const rolledBack = barrier(), continueRetry = barrier()
    let attemptedInsert = false
    let firstRollbackCode: string | undefined
    const service = new TaskService(createDbProbe(testDb.db, {
      beforeQuery: text => { if (/insert\s+into\s+"tasks"/i.test(text)) attemptedInsert = true },
      afterRollback: async error => {
        if (firstRollbackCode === undefined && pgCode(error) === '55P03') {
          firstRollbackCode = pgCode(error)
          rolledBack.release()
          await continueRetry.promise
        }
      },
    }))
    const create = observed(service.create(owner, CreateTaskInput.parse(payload('Поздняя', { responsibleId: ids().e1, divisionScope: 'division', divisionId: projectA.id }))))
    let archive: ReturnType<Company['call']> | undefined
    try {
      await reached(rolledBack.promise)
      expect(attemptedInsert).toBe(true)
      expect(firstRollbackCode).toBe('55P03')
      expect(await testDb.db.select().from(tasks)).toEqual([])
      expect(await testDb.db.select().from(taskEvents)).toEqual([])
      archive = observed(company.call('o', 'POST', `/api/divisions/${projectA.id}/archive`, { archived: true }))
      await gate.release()
      const archived = await archive
      expect(archived.statusCode, archived.body).toBe(200)
      expect(archived.json().dependencies.taskCount).toBe(0)
      continueRetry.release()
      await expect(create).rejects.toMatchObject({ status: 409, body: { error: 'division_archived' } })
      expect(await testDb.db.select().from(tasks)).toEqual([])
      expect(await testDb.db.select().from(taskEvents)).toEqual([])
      expect((await testDb.db.select().from(divisions))[0]!.archivedAt).not.toBeNull()
    } finally {
      continueRetry.release()
      await gate.release()
      await create.catch(() => {})
      await archive?.catch(() => {})
    }
  })

  it('task create commits before queued archive while its successful INSERT retains the shared lock', async () => {
    const projectA = await division(), owner = await actor('o')
    const inserted = barrier(), continueCreate = barrier()
    let paused = false
    const service = new TaskService(createDbProbe(testDb.db, {
      afterQuery: async text => {
        if (!paused && /insert\s+into\s+"tasks"/i.test(text)) {
          paused = true
          inserted.release()
          await continueCreate.promise
        }
      },
    }))
    const create = observed(service.create(owner, CreateTaskInput.parse(payload('Ранняя', { responsibleId: ids().e1, divisionScope: 'division', divisionId: projectA.id }))))
    let archive: ReturnType<Company['call']> | undefined
    try {
      await reached(inserted.promise)
      archive = observed(company.call('o', 'POST', `/api/divisions/${projectA.id}/archive`, { archived: true }))
      // Pause after successful SQL, where the task's 100ms lock_timeout cannot trigger rollback.
      await waitForLockWaiters(testDb, 1)
      const waiting = await testDb.pool.query<{ n: number }>(
        `select count(*)::int as n from pg_locks where locktype='advisory' and not granted
          and mode='ExclusiveLock' and objid=2026110601::oid
          and database=(select oid from pg_database where datname=current_database())`,
      )
      expect(waiting.rows[0]!.n).toBe(1)
      continueCreate.release()
      const made = await create
      expect(made.divisionId).toBe(projectA.id)
      const archived = await archive
      expect(archived.statusCode, archived.body).toBe(200)
      expect(archived.json().dependencies.taskCount).toBe(1)
      expect((await service.details(owner, made.id)).task.divisionId).toBe(projectA.id)
      expect((await testDb.db.select().from(divisions))[0]!.archivedAt).not.toBeNull()
    } finally {
      continueCreate.release()
      await create.catch(() => {})
      await archive?.catch(() => {})
    }
  })

  it('head confirmation before queued invite rejects inconsistent new hire; inverse order makes preview stale', async () => {
    const department = await unit(['e1']), plan = headPlan(department.id, ids().m1)
    const preview = await previewHeads(testDb.db, await actor('o'), plan)
    const gate = await holdLock(testDb, 'select pg_advisory_xact_lock(2026110601)')
    const confirm = observed(confirmHeads(testDb.db, await actor('o'), plan, preview.previewToken))
    let hiring: ReturnType<Company['call']> | undefined
    try {
      await waitForLockWaiters(testDb, 1)
      hiring = observed(invite(`raced${++sequence}`, { unitId: department.id, managerId: ids().m2 }))
      await waitForLockWaiters(testDb, 2); await gate.release()
      await confirm
      expect((await hiring).statusCode).toBe(409)
    } finally { await gate.release(); await confirm.catch(() => {}); await hiring?.catch(() => {}) }
    await assign(headPlan(department.id, null))
    const second = await previewHeads(testDb.db, await actor('o'), plan)
    expect((await invite(`first${++sequence}`, { unitId: department.id, managerId: ids().m2 })).statusCode).toBe(201)
    await expect(confirmHeads(testDb.db, await actor('o'), plan, second.previewToken)).rejects.toMatchObject({ status: 409, body: { error: 'stale_preview' } })
  })

  it('whole directory holds a snapshot across user/head reads while a head+manager commit is queued', async () => {
    const department = await unit(['e1']), plan = headPlan(department.id, ids().d2)
    const preview = await previewHeads(testDb.db, await actor('o'), plan), owner = await actor('o')
    // Pause the directory after its users projection. The writer must wait for its transaction's shared lock.
    let opened!: () => void, resume!: () => void
    const paused = new Promise<void>((resolve) => { opened = resolve })
    const resumed = new Promise<void>((resolve) => { resume = resolve })
    const connect = testDb.pool.connect.bind(testDb.pool)
    const spy = vi.spyOn(testDb.pool, 'connect').mockImplementation((async (...args: unknown[]) => {
      if (args.length) return (connect as (...args: unknown[]) => unknown)(...args)
      const client = await connect()
      const original = client.query.bind(client)
      client.query = (async (...queryArgs: unknown[]) => {
        const result = await (original as (...args: unknown[]) => Promise<unknown>)(...queryArgs)
        const text = typeof queryArgs[0] === 'object' ? (queryArgs[0] as { text?: string }).text : queryArgs[0]
        if (typeof text === 'string' && text.includes('ARRAY(SELECT division_id::text') && !text.includes('jsonb_build_object')) {
          opened(); await resumed
        }
        return result
      }) as typeof client.query
      return client
    }) as typeof testDb.pool.connect)
    let reading: Promise<unknown> | undefined, writing: Promise<unknown> | undefined
    try {
      reading = observed(loadDirectory(testDb.db))
      await paused
      // Remove the interception for new connections; the pinned reader remains paused.
      spy.mockRestore()
      writing = observed(confirmHeads(testDb.db, owner, plan, preview.previewToken))
      await waitForLockWaiters(testDb, 1)
      resume()
      const snapshot = await reading as Awaited<ReturnType<typeof loadDirectory>>
      expect(snapshot.users.find((person) => person.id === ids().e1)!.managerId).toBe(ids().m1)
      expect(snapshot.units.find((unit) => unit.id === department.id)!.headUserId).toBeNull()
      await writing
      const after = await loadDirectory(testDb.db)
      expect(after.users.find((person) => person.id === ids().e1)!.managerId).toBe(ids().d2)
      expect(after.units.find((unit) => unit.id === department.id)!.headUserId).toBe(ids().d2)
    } finally { resume(); spy.mockRestore(); await reading?.catch(() => {}); await writing?.catch(() => {}) }
  })
})
