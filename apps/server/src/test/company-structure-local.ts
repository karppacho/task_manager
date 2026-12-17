/** Private synthetic App server. Never reads .env, starts the scheduler, or uses external providers. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { buildApp } from '../app'
import { encryptSecret, generateRecoveryCodes, generateTotpSecret, hashPassword, parseEncryptionKey } from '../auth'
import { loadConfig } from '../config'
import { offices, recoveryCodes, sessions, tasks, units, users } from '../db/schema'
import { liveHub } from '../modules/chats/hub'
import { createCompany, type Person } from './company'
import { createTestDb, type TestDb } from './test-db'

const candidateRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const auditRoot = resolve(process.env.COMPANY_AUDIT_DIR ?? '')
assert.ok(process.env.COMPANY_AUDIT_DIR && isAbsolute(process.env.COMPANY_AUDIT_DIR), 'Explicit absolute COMPANY_AUDIT_DIR required')
assert.match(basename(auditRoot), /^company-structure-[a-z\d-]+$/i)
assert.equal(basename(dirname(auditRoot)), 'audit')
assert.equal(basename(dirname(dirname(auditRoot))), 'docs')
const port = Number(process.env.COMPANY_SERVER_PORT ?? 3550)
assert.equal(port, 3550, 'This local launcher is restricted to the agreed port3550')
const adminUrl = new URL(process.env.TEST_DATABASE_URL ?? '')
assert.equal(adminUrl.hostname, '127.0.0.1')
assert.equal(adminUrl.port, '5433')
const origin = `http://127.0.0.1:${port}`
const webDist = join(auditRoot, 'web')
const storage = join(auditRoot, 'files')
await mkdir(storage, { recursive: true })
const privateDir = join(auditRoot, 'private')
await mkdir(privateDir, { recursive: true })
const credentialsPath = join(privateDir, 'credentials.json')
const sharedPath = await realpath(fileURLToPath(import.meta.resolve('@task-manager/shared/model')))
assert.ok(!relative(candidateRoot, sharedPath).startsWith('..'), 'The candidate must resolve its own shared sources')
await new Promise<void>((done, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(port, '127.0.0.1', () => probe.close((error) => error ? reject(error) : done()))
})

let database: TestDb | undefined
let app: ReturnType<typeof buildApp> | undefined
let closing: Promise<void> | undefined
async function close() {
  return closing ??= (async () => {
    if (database) {
      const active = await database.db.select({ id: sessions.id }).from(sessions)
      liveHub.closeSessions(active.map(({ id }) => id))
    }
    try { await app?.close() } finally { await database?.drop() }
  })()
}
process.once('SIGTERM', () => void close().finally(() => process.exit(0)))
process.once('SIGINT', () => void close().finally(() => process.exit(0)))
process.once('disconnect', () => void close().finally(() => process.exit(0)))
process.on('message', (message: { type?: string }) => {
  if (message.type === 'shutdown') void close().finally(() => process.exit(0))
})

try {
  database = await createTestDb()
  const databaseUrl = database.pool.options.connectionString!
  const dbName = new URL(databaseUrl).pathname.slice(1)
  assert.match(dbName, /^tasks_test_[a-f\d]{12}$/)
  const encryptionKey = randomBytes(32).toString('base64')
  // Explicit allowlist: process.env (Telegram, VAPID, S3 and .env) is never passed to loadConfig.
  const config = loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), PUBLIC_URL: origin,
    DATABASE_URL: databaseUrl,
    WEB_DIST: webDist, FILE_STORAGE: 'local', FILE_STORAGE_DIR: storage,
    TOTP_ENCRYPTION_KEY: encryptionKey, TELEGRAM_POLLING: 'false', HELP_TOURS: 'false' })
  app = buildApp(config, { db: database.db, schedule: false })
  await app.ready()
  await database.db.delete(units)
  const departments = await database.db.insert(units).values([
    { name: 'Продажи', sort: 10 }, { name: 'Дизайн', sort: 20 },
    { name: 'Маркетинг', sort: 30 }, { name: 'ИТ', sort: 40 },
  ]).returning()
  const places = await database.db.insert(offices).values([
    { name: 'Примерная', address: 'ул. Примерная, д.1', sort: 10 }, { name: 'Офис Б', address: 'Тестовый адрес 2', sort: 20 },
    { name: 'Офис В', address: 'Тестовый адрес 3', sort: 30 }, { name: 'Офис Г', address: 'Тестовый адрес 4', sort: 40 },
  ]).returning()
  const company = await createCompany(database, app)
  const password = randomBytes(24).toString('base64url')
  const passwordHash = await hashPassword(password)
  const labels: Partial<Record<Person, [string, string, string, number | null, number | null]>> = {
    o: ['Собственник', 'Тестовый', 'Собственник тестовой компании', null, null],
    d1: ['Вадим', 'Примеров', 'Руководитель маркетинга и ИТ', 2, 0],
    d2: ['Директор', 'Примеров', 'Директор направления', 0, 0],
    m1: ['Анна', 'Макетова', 'Маркетолог', 2, 0],
    m2: ['Иван', 'Макетов', 'Руководитель ИТ', 3, 1],
    e1: ['Кирилл', 'Макетов', 'Специалист маркетинга', 2, 0],
    e2: ['Елена', 'Макетова', 'Дизайнер', 2, 1],
    e3: ['Олег', 'Макетов', 'Разработчик', 3, 1],
    l2: ['Ирина', 'Макетова', 'Менеджер дизайна', 1, 1],
    z: ['Сотрудник', 'Макетов', 'Координатор проекта Альфа', 0, 0],
    adm: ['Администратор', 'Тестовый', 'Администратор', null, null],
  }
  const credentials: Record<string, unknown> = {}
  for (const [who, id] of Object.entries(company.ids) as [Person, string][]) {
    if (who === 'x') continue
    const label = labels[who]!
    const secret = generateTotpSecret()
    const codes = generateRecoveryCodes()
    const login = `company.${who}`
    await database.db.update(users).set({ login, firstName: label[0], lastName: label[1], jobTitle: label[2],
      unitId: label[3] === null ? null : departments[label[3]]!.id,
      officeId: label[4] === null ? null : places[label[4]]!.id,
      passwordHash, totpEnabled: true, totpSecretEnc: encryptSecret(secret, parseEncryptionKey(encryptionKey)),
    }).where(eq(users.id, id))
    await database.db.insert(recoveryCodes).values(codes.hashes.map((codeHash) => ({ userId: id, codeHash })))
    credentials[who] = { id, login, password, recoveryCodes: codes.codes, sessionToken: company.tokens[who] }
  }
  const brands: string[] = []
  for (const [name, officeIds] of [['Проект Альфа', places.map(item => item.id)], ['Проект Бета', [places[0]!.id]], ['Проект Гамма', [places[1]!.id]], ['Архивное направление', []]] as [string, string[]][]) {
    const created = await company.call('o', 'POST', '/api/divisions', { name, officeIds })
    assert.equal(created.statusCode, 201)
    brands.push(created.json<{ id: string }>().id)
  }
  for (const [who, membership] of Object.entries({
    d1: { divisionScope: 'all', divisionIds: [] }, m1: { divisionScope: 'all', divisionIds: [] },
    e1: { divisionScope: 'selected', divisionIds: [brands[0]] }, e2: { divisionScope: 'selected', divisionIds: [brands[0], brands[1]] },
    m2: { divisionScope: 'all', divisionIds: [] }, e3: { divisionScope: 'all', divisionIds: [] },
    d2: { divisionScope: 'selected', divisionIds: [brands[0]] }, l2: { divisionScope: 'selected', divisionIds: [brands[1], brands[2]] },
  })) {
    const response = await company.call('o', 'PATCH', `/api/users/${company.ids[who as Person]}`, membership)
    assert.equal(response.statusCode, 200)
  }
  const plan = { assignments: [departments[2]!, departments[3]!].map(unit => ({ unitId: unit.id, headUserId: company.ids.d1 })), transfers: [{ userId: company.ids.m2, managerId: company.ids.d1 }] }
  const preview = await company.call('o', 'POST', '/api/admin/structure/heads/preview', plan)
  assert.equal(preview.statusCode, 200)
  const applied = await company.call('o', 'POST', '/api/admin/structure/heads/confirm', { plan, previewToken: preview.json<{ previewToken: string }>().previewToken })
  assert.equal(applied.statusCode, 204)
  const taskIds: string[] = []
  for (const [title, responsible, state] of [
    ['Подготовить макет для тестовой кампании', 'e1', 'new'],
    ['Проверить тестовый сайт дизайна', 'e3', 'in_progress'],
    ['Согласовать объявления Проект Альфа', 'm1', 'new'],
    ['Обновить каталог Проект Гамма', 'l2', 'new'],
    ['Завершённая тестовая задача', 'e2', 'done'],
  ] as const) {
    const created = await company.call('o', 'POST', '/api/tasks', { title,
      responsibleId: company.ids[responsible], dueDate: '2026-12-20',
      divisionScope: taskIds.length === 2 ? 'company' : 'division', divisionId: taskIds.length === 2 ? null : brands[taskIds.length === 0 ? 3 : taskIds.length % 3] })
    assert.equal(created.statusCode, 201, 'Synthetic fixture task creation failed')
    const id = created.json<{ id: string }>().id
    taskIds.push(id)
    if (state !== 'new') {
      const updated = await company.call(state === 'in_progress' ? responsible : 'o', 'POST', `/api/tasks/${id}/transition`, { to: state })
      assert.equal(updated.statusCode, 200, 'Synthetic fixture transition failed')
    }
  }
  assert.equal((await company.call('o', 'POST', `/api/divisions/${brands[3]}/archive`, { archived: true })).statusCode, 200)
  let removalArchiveId: string | undefined
  if (process.env.COMPANY_CHECK_STAGE === '4') {
    const created = await company.call('o', 'POST', '/api/tasks', { title: 'Архивная задача для проверки удаления offline', responsibleId: company.ids.e1, dueDate: '2026-09-01' })
    assert.equal(created.statusCode, 201)
    removalArchiveId = created.json<{ id: string }>().id
    assert.equal((await company.call('o', 'POST', `/api/tasks/${removalArchiveId}/transition`, { to: 'done' })).statusCode, 200)
    await database.db.update(tasks).set({ completedAt: new Date('2026-09-01T09:00:00Z') }).where(eq(tasks.id, removalArchiveId))
  }
  await writeFile(credentialsPath, JSON.stringify({ origin, database: dbName, users: credentials }, null, 2), { mode: 0o600 })
  await app.listen({ host: '127.0.0.1', port })
  const metadata = { type: 'ready', origin, pid: process.pid, database: dbName, credentialsPath, taskIds, removalArchiveId,
    candidateRoot, sharedPath, webDist, storage, schedule: false, telegram: false, push: false, s3: false }
  await writeFile(join(auditRoot, 'server.json'), JSON.stringify(metadata, null, 2))
  if (process.send) process.send(metadata)
  else process.stdout.write(JSON.stringify({ origin, pid: process.pid, database: dbName, credentialsPath }) + '\n')
} catch (error) {
  // Keep error bodies and any connection strings out of stdout/stderr.
  const message = error instanceof Error ? error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/g, '[database URL redacted]') : 'Local server failed'
  process.stderr.write(message + '\n')
  await close()
  process.exitCode = 1
}
