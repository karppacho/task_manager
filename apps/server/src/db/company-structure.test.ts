import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { eq } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app'
import { loadConfig } from '../config'
import { loadCompanyStructure, loadDirectory, loadUserDto, loadUserDtos } from '../modules/org/org'
import { removeAvatar, setAvatar } from '../modules/people/avatar'
import { loadTasks } from '../modules/tasks/repository'
import { createStorage } from '../storage'
import { createCompany } from '../test/company'
import { createDb, migrationsFolder, runMigrations, type DbHandle } from './client'
import { divisionOffices, divisions, mcpRequests, offices, tasks, unitDivisions, units, userDivisions, users } from './schema'

const adminUrl = process.env.TEST_DATABASE_URL
const owned: { name: string; handle: DbHandle }[] = []
const temporary = mkdtempSync(join(tmpdir(), 'task-manager-company-schema-'))
const proof: Record<string, unknown> = {}
let admin: pg.Client
let fresh: DbHandle
let legacy: DbHandle
let counter = 0

function safeBaseUrl(): URL {
  const url = new URL(adminUrl!)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '5433')
  return url
}
async function ownDb(): Promise<DbHandle> {
  const name = `tasks_company_structure_${randomBytes(6).toString('hex')}`
  assert.match(name, /^tasks_company_structure_[a-f\d]{12}$/)
  const url = safeBaseUrl()
  await admin.query(`CREATE DATABASE ${name}`)
  url.pathname = '/' + name
  const handle = createDb(url.toString(), { max: 2 })
  owned.push({ name, handle })
  return handle
}
function code(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: { code?: string } }
  return value.cause?.code ?? value.code
}
async function refused(work: Promise<unknown>, expected: string) {
  let error: unknown
  try { await work } catch (caught) { error = caught }
  expect(code(error)).toBe(expected)
}
async function person(handle = fresh, extra: Partial<typeof users.$inferInsert> = {}) {
  return (await handle.db.insert(users).values({ login: `structure.${++counter}`, firstName: 'Имя', lastName: 'Тестовый', ...extra }).returning())[0]!
}
async function direction(name = `Направление${++counter}`) {
  return (await fresh.db.insert(divisions).values({ name }).returning())[0]!
}
async function department(extra: Partial<typeof units.$inferInsert> = {}) {
  return (await fresh.db.insert(units).values({ name: `Отдел${++counter}`, ...extra }).returning())[0]!
}
async function legacySnapshot(handle: DbHandle, upgraded = false) {
  const result = await handle.pool.query(`SELECT jsonb_build_object(
    'users', (SELECT jsonb_agg(to_jsonb(u) ${upgraded ? "- 'division_scope'" : ''} ORDER BY u.id) FROM users u),
    'units', (SELECT jsonb_agg(to_jsonb(u) ${upgraded ? "- 'division_scope' - 'head_user_id'" : ''} ORDER BY u.id) FROM units u),
    'offices', (SELECT jsonb_agg(to_jsonb(o) ${upgraded ? "- 'address'" : ''} ORDER BY o.id) FROM offices o),
    'tasks', (SELECT jsonb_agg(to_jsonb(t) ${upgraded ? "- 'division_scope' - 'division_id' - 'require_result_comment' - 'result_comment' - 'last_submitted_at'" : ''} ORDER BY t.id) FROM tasks t)
  ) AS data`)
  return result.rows[0].data
}

describe.skipIf(!adminUrl)('company structure migration and projections on private Postgres5433', () => {
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: safeBaseUrl().toString() })
    await admin.connect()
    fresh = await ownDb()
    await runMigrations(fresh.db)
    legacy = await ownDb()
    // A genuinely old schema, with its own migration journal through0015, not a latest-schema fixture.
    const oldFolder = join(temporary, 'old-migrations')
    mkdirSync(join(oldFolder, 'meta'), { recursive: true })
    const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
    journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 15)
    expect(journal.entries.at(-1).tag).toBe('0015_done_tasks_index')
    writeFileSync(join(oldFolder, 'meta/_journal.json'), JSON.stringify(journal))
    for (const entry of journal.entries) copyFileSync(join(migrationsFolder, entry.tag + '.sql'), join(oldFolder, entry.tag + '.sql'))
    await migrate(legacy.db, { migrationsFolder: oldFolder })
    const ownerId = randomUUID(), managerId = randomUUID(), employeeId = randomUUID(), secondId = randomUUID()
    const marketingId = randomUUID(), itId = randomUUID(), officeId = randomUUID()
    await legacy.pool.query("INSERT INTO units(id,name,admin_rights) VALUES($1,'Проект Альфа',$2),($3,'ИТ',$4)",
      [marketingId, { invite: true, see_all_tasks: true }, itId, { set_hot: true }])
    await legacy.pool.query("INSERT INTO offices(id,name) VALUES($1,'Свободное старое имя · адрес не выделять')", [officeId])
    await legacy.pool.query("INSERT INTO users(id,login,first_name,last_name,role,is_admin) VALUES($1,'old.owner','Собственник','Тестовый','owner',true)", [ownerId])
    await legacy.pool.query("INSERT INTO users(id,login,first_name,last_name,manager_id,unit_id,office_id) VALUES($1,'old.manager','Руководитель','Тестовый',$2,$3,$4)", [managerId, ownerId, marketingId, officeId])
    await legacy.pool.query("INSERT INTO users(id,login,first_name,last_name,manager_id,unit_id,office_id,admin_rights) VALUES($1,'old.employee','Сотрудник','Тестовый',$2,$3,$4,$5),($6,'old.it','Разработчик','Тестовый',$2,$7,$4,'{}')",
      [employeeId, managerId, marketingId, officeId, { invite: false, set_structure: true, set_hot: false }, secondId, itId])
    await legacy.pool.query("INSERT INTO tasks(title,author_id,responsible_id,due_date) VALUES('Старая задача без выдуманного бренда',$1,$2,'2026-12-20')", [ownerId, employeeId])
    const oldTaskId = (await legacy.pool.query('SELECT id FROM tasks')).rows[0].id as string
    const oldResult = { content: [{ type: 'text', text: `Created ${oldTaskId}` }], structuredContent: { task: { id: oldTaskId } } }
    await legacy.pool.query("INSERT INTO mcp_requests(user_id,key,tool,result,created_at) VALUES($1,'legacy-executed','create_task',$2,'2026-11-01T10:00:00Z'),($1,'legacy-pending','create_task',NULL,'2026-11-01T10:00:00Z')", [ownerId, oldResult])
    const before = await legacySnapshot(legacy)
    await runMigrations(legacy.db)
    expect(await legacySnapshot(legacy, true)).toEqual(before)
    const receipts = await legacy.db.select().from(mcpRequests)
    expect(receipts.find((row) => row.key === 'legacy-executed')).toMatchObject({ result: oldResult, executedAt: new Date('2026-11-01T10:00:00Z'), taskIds: [oldTaskId], redactedAt: null })
    expect(receipts.find((row) => row.key === 'legacy-pending')).toMatchObject({ result: null, executedAt: null, taskIds: [], redactedAt: null })
    proof.legacyMcpReceipts = { completedMarkerAndReferencesBackfilled: true, pendingRemainsUnknown: true, fullPayloadUnchanged: true }
    const currentJournal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
    proof.legacy = { migratedFrom: '0015', migratedTo: currentJournal.entries.at(-1).tag, oldFieldsUnchanged: true, users: 4, departments: 2, offices: 1, tasks: 1 }
  }, 60_000)

  afterAll(async () => {
    const names = owned.map(({ name }) => name)
    for (const { name, handle } of owned) {
      assert.match(name, /^tasks_company_structure_[a-f\d]{12}$/)
      assert.equal(new URL(handle.pool.options.connectionString!).port, '5433')
      handle.pool.on('error', () => {})
      await handle.close()
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    }
    if (admin) {
      const remaining = await admin.query('SELECT datname FROM pg_database WHERE datname = ANY($1::text[])', [names])
      expect(remaining.rows).toEqual([])
      proof.cleanup = { databases: names, remaining: [] }
      await admin.end()
    }
    if (process.env.COMPANY_AUDIT_DIR) writeFileSync(join(process.env.COMPANY_AUDIT_DIR, 'migration-proof.json'), JSON.stringify(proof, null, 2))
    assert.ok(resolve(temporary).startsWith(resolve(tmpdir(), 'task-manager-company-schema-')))
    rmSync(temporary, { recursive: true, force: true })
  }, 60_000)

  it('adds conservative defaults without changing legacy rights, managers, office names or task participants', async () => {
    expect((await legacy.db.select().from(users)).every((row) => row.divisionScope === 'unspecified')).toBe(true)
    expect((await legacy.db.select().from(units)).every((row) => row.divisionScope === 'all' && row.headUserId === null)).toBe(true)
    expect((await legacy.db.select().from(offices))[0]!.address).toBeNull()
    expect((await legacy.db.select().from(tasks))[0]).toMatchObject({
      divisionScope: 'unspecified', divisionId: null,
      requireResultComment: false, resultComment: null, lastSubmittedAt: null,
    })
    expect(await legacy.db.select().from(divisions)).toEqual([])
    expect(await legacy.db.select().from(userDivisions)).toEqual([])
    expect(await legacy.db.select().from(unitDivisions)).toEqual([])
  })

  it('enforces normalized division names, unique links, reverse indexes and archival references', async () => {
    const division = await direction('  Ｔeam\u00a0 One  ')
    await refused(fresh.db.insert(divisions).values({ name: 'team   one' }), '23505')
    await refused(fresh.db.insert(divisions).values({ name: '\u00a0' }), '23514')
    const office = (await fresh.db.insert(offices).values({ name: 'Один общий офис', address: 'Тестовый адрес' }).returning())[0]!
    const another = await direction()
    await fresh.db.insert(divisionOffices).values([{ divisionId: division.id, officeId: office.id }, { divisionId: another.id, officeId: office.id }])
    await refused(fresh.db.insert(divisionOffices).values({ divisionId: division.id, officeId: office.id }), '23505')
    await fresh.db.update(divisions).set({ archivedAt: new Date('2026-11-06T12:00:00Z') }).where(eq(divisions.id, division.id))
    expect((await loadCompanyStructure(fresh.db)).divisions.find((row) => row.id === division.id)).toMatchObject({ archivedAt: '2026-11-06T12:00:00.000Z', officeIds: [office.id] })
    await refused(fresh.db.delete(divisions).where(eq(divisions.id, division.id)), '23503')
    const indexes = await fresh.pool.query("SELECT indexname FROM pg_indexes WHERE indexname IN ('user_divisions_division_idx','unit_divisions_division_idx','division_offices_office_idx','units_head_user_idx','tasks_division_idx')")
    expect(indexes.rowCount).toBe(5)
  })

  it('rejects invalid scope/list states on COMMIT and accepts atomic scope/link transitions in either order', async () => {
    const division = await direction()
    for (const kind of ['users', 'units'] as const) {
      for (const scope of ['selected', 'all'] as const) {
        const client = await fresh.pool.connect()
        try {
          await client.query('BEGIN')
          const created = kind === 'users'
            ? await client.query("INSERT INTO users(login,first_name,last_name,division_scope) VALUES($1,'Имя','Тестовый',$2) RETURNING id", [`commit.${++counter}`, scope])
            : await client.query('INSERT INTO units(name,division_scope) VALUES($1,$2) RETURNING id', [`Commit${++counter}`, scope])
          // These statements succeed; only the final COMMIT must reject the inconsistent whole.
          if (scope === 'all') await client.query(`INSERT INTO ${kind === 'users' ? 'user_divisions(user_id' : 'unit_divisions(unit_id'},division_id) VALUES($1,$2)`, [created.rows[0].id, division.id])
          await refused(client.query('COMMIT'), '23514')
        } finally { await client.query('ROLLBACK'); client.release() }
      }
    }
    const user = await person()
    await fresh.db.transaction(async (tx) => {
      await tx.insert(userDivisions).values({ userId: user.id, divisionId: division.id })
      await tx.update(users).set({ divisionScope: 'selected' }).where(eq(users.id, user.id))
    })
    await refused(fresh.db.delete(userDivisions).where(eq(userDivisions.userId, user.id)), '23514')
    await fresh.db.transaction(async (tx) => {
      await tx.update(users).set({ divisionScope: 'all' }).where(eq(users.id, user.id))
      await tx.delete(userDivisions).where(eq(userDivisions.userId, user.id))
    })
    expect(await loadUserDto(fresh.db, user)).toMatchObject({ divisionScope: 'all', divisionIds: [] })
    proof.deferredConstraints = true
  })

  it('supports one head of multiple departments and task contexts independent from reassignment', async () => {
    const head = await person(), first = await person(), second = await person()
    const a = await department({ headUserId: head.id }), b = await department({ headUserId: head.id })
    expect((await loadUserDto(fresh.db, head)).headedUnitIds.sort()).toEqual([a.id, b.id].sort())
    const division = await direction()
    for (const invalid of [
      { divisionScope: 'company', divisionId: division.id }, { divisionScope: 'unspecified', divisionId: division.id },
      { divisionScope: 'division', divisionId: null }, { divisionScope: 'invalid', divisionId: null },
    ]) await refused(fresh.pool.query('INSERT INTO tasks(title,author_id,responsible_id,due_date,division_scope,division_id) VALUES($1,$2,$3,$4,$5,$6)',
      ['Контекст', head.id, first.id, '2026-12-20', invalid.divisionScope, invalid.divisionId]), '23514')
    const task = (await fresh.db.insert(tasks).values({ title: 'Проект Бета для общего сотрудника', authorId: head.id,
      responsibleId: first.id, dueDate: '2026-12-20', divisionScope: 'division', divisionId: division.id }).returning())[0]!
    await fresh.db.update(tasks).set({ responsibleId: second.id }).where(eq(tasks.id, task.id))
    expect((await fresh.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]).toMatchObject({ responsibleId: second.id, divisionScope: 'division', divisionId: division.id })
    expect((await loadTasks(fresh.db, eq(tasks.id, task.id)))[0]).toMatchObject({ responsibleId: second.id, divisionScope: 'division', divisionId: division.id })
    await refused(fresh.db.delete(divisions).where(eq(divisions.id, division.id)), '23503')
  })

  it('projects stale mutation rows and directory scopes with links from a single statement snapshot', async () => {
    const user = await person(fresh, { divisionScope: 'all' })
    const division = await direction()
    await fresh.db.transaction(async (tx) => {
      await tx.update(users).set({ divisionScope: 'selected' }).where(eq(users.id, user.id))
      await tx.insert(userDivisions).values({ userId: user.id, divisionId: division.id })
    })
    const spy = vi.spyOn(fresh.pool, 'query')
    try {
      expect(await loadUserDto(fresh.db, user)).toMatchObject({ divisionScope: 'selected', divisionIds: [division.id] })
      expect(spy).toHaveBeenCalledTimes(1)
      spy.mockClear()
      await loadUserDtos(fresh.db, [user, user])
      expect(spy).toHaveBeenCalledTimes(1)
    } finally { spy.mockRestore() }
    const selectedRow = (await fresh.db.select().from(users).where(eq(users.id, user.id)))[0]!
    await fresh.db.transaction(async (tx) => {
      await tx.delete(userDivisions).where(eq(userDivisions.userId, user.id))
      await tx.update(users).set({ divisionScope: 'all' }).where(eq(users.id, user.id))
    })
    expect(await loadUserDto(fresh.db, selectedRow)).toMatchObject({ divisionScope: 'all', divisionIds: [] })
    const unit = await department()
    let statements = 0
    const interleaved = { execute: async (query: Parameters<typeof fresh.db.execute>[0]) => {
      const snapshot = await fresh.db.execute(query)
      statements += 1
      // A concurrent COMMIT after the projection took its snapshot must not be mixed into that result.
      await fresh.db.transaction(async (tx) => {
        await tx.update(units).set({ divisionScope: 'selected' }).where(eq(units.id, unit.id))
        await tx.insert(unitDivisions).values({ unitId: unit.id, divisionId: division.id })
      })
      return snapshot
    } } as unknown as Parameters<typeof loadCompanyStructure>[0]
    expect((await loadCompanyStructure(interleaved)).units.find((row) => row.id === unit.id)).toMatchObject({ divisionScope: 'all', divisionIds: [] })
    expect(statements).toBe(1)
    expect((await loadCompanyStructure(fresh.db)).units.find((row) => row.id === unit.id)).toMatchObject({ divisionScope: 'selected', divisionIds: [division.id] })
    proof.coherentProjections = true
  })

  it('keeps memberships/leadership in me, contacts, updates, avatars, invitations and disable responses', async () => {
    const handle = await ownDb()
    await runMigrations(handle.db)
    const config = loadConfig({ NODE_ENV: 'test', PUBLIC_URL: 'http://127.0.0.1:3550', FILE_STORAGE_DIR: join(temporary, 'files') })
    const app = buildApp(config, { db: handle.db, schedule: false })
    try {
      const company = await createCompany({ ...handle, drop: async () => {} }, app)
      const division = (await handle.db.insert(divisions).values({ name: 'Только тест' }).returning())[0]!
      const unit = (await handle.db.insert(units).values({ name: 'Руководимый отдел', headUserId: company.ids.e1 }).returning())[0]!
      await handle.db.transaction(async (tx) => {
        await tx.update(users).set({ divisionScope: 'selected' }).where(eq(users.id, company.ids.e1))
        await tx.insert(userDivisions).values({ userId: company.ids.e1, divisionId: division.id })
      })
      const expected = { divisionScope: 'selected', divisionIds: [division.id], headedUnitIds: [unit.id] }
      const me = await company.call('e1', 'GET', '/api/auth/me')
      expect(me.statusCode).toBe(200)
      expect(me.json().me).toMatchObject(expected)
      const contact = await company.call('e1', 'PATCH', '/api/users/me', { phone: '+79990000000' })
      expect(contact.statusCode).toBe(200)
      expect(contact.json()).toMatchObject(expected)
      const updated = await company.call('o', 'PATCH', `/api/users/${company.ids.e1}`, { jobTitle: 'Новая тестовая роль' })
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject(expected)
      const storage = createStorage(config)
      expect(await setAvatar(handle.db, storage, company.ids.e1, Buffer.from('synthetic fixture'), 'image/png')).toMatchObject(expected)
      expect(await removeAvatar(handle.db, storage, company.ids.e1)).toMatchObject(expected)
      const invited = await company.call('o', 'POST', '/api/users', { login: 'new.fixture', firstName: 'Новый', lastName: 'Тестовый', managerId: company.ids.o })
      expect(invited.statusCode).toBe(201)
      expect(invited.json().user).toMatchObject({ divisionScope: 'unspecified', divisionIds: [], headedUnitIds: [] })
      // A later workflow forbids blocking a department head, including an empty department: remove that assignment first.
      await handle.db.update(units).set({ headUserId: null }).where(eq(units.id, unit.id))
      const afterHeadRemoved = { ...expected, headedUnitIds: [] }
      const disabled = await company.call('o', 'POST', `/api/users/${company.ids.e1}/disable`)
      expect(disabled.statusCode).toBe(200)
      expect(disabled.json()).toMatchObject(afterHeadRemoved)
      const directory = await loadDirectory(handle.db)
      expect(directory.users.find((row) => row.id === company.ids.e1)).toMatchObject(afterHeadRemoved)
      expect(JSON.stringify(directory)).not.toMatch(/passwordHash|totpSecretEnc|adminRights/)
      proof.dtoMutationSurfaces = true
    } finally { await app.close() }
  }, 30_000)
})
