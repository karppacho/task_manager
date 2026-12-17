import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CreateTaskInput, type Actor } from '@task-manager/shared/model'
import pg from 'pg'
import { buildApp } from '../app'
import { loadConfig } from '../config'
import { LocalStorage } from '../storage/local'
import { AttachmentService } from '../modules/attachments/service'
import { ChatService } from '../modules/chats/service'
import { loadActors } from '../modules/rights/actor'
import { TaskRemovalService } from '../modules/tasks/removal'
import { TaskService } from '../modules/tasks/service'
import { createCompany, type Person } from './company'
import { createTestDb, TEST_DATABASE_URL } from './test-db'

export async function removalFixture(label: string) {
  const testDb = await createTestDb()
  const name = new URL(testDb.pool.options.connectionString!).pathname.slice(1)
  const audit = (value: object) => {
    if (!process.env.COMPANY_AUDIT_DIR) return
    mkdirSync(process.env.COMPANY_AUDIT_DIR, { recursive: true })
    const path = join(process.env.COMPANY_AUDIT_DIR, 'backend-databases.json')
    const previous = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as object[] : []
    writeFileSync(path, JSON.stringify([...previous, { label, database: name, ...value }], null, 2))
  }
  let dir: string | undefined
  let app: ReturnType<typeof buildApp> | undefined
  const verifyDropped = async () => {
    const url = new URL(TEST_DATABASE_URL!)
    assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.port, '5433')
    const admin = new pg.Client({ connectionString: url.toString() })
    await admin.connect()
    try {
      const remaining = (await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [name])).rows
      audit({ state: 'dropped', remaining })
      assert.deepEqual(remaining, [])
    } finally { await admin.end() }
  }
  const close = async () => {
    try { await app?.close() } finally {
      try {
        await testDb.drop()
        await verifyDropped()
      } finally {
        if (dir) {
          assert.ok(resolve(dir).startsWith(resolve(tmpdir(), 'tm-removal-')))
          await rm(dir, { recursive: true, force: true })
        }
      }
    }
  }
  try {
    audit({ state: 'created' })
    dir = await mkdtemp(join(tmpdir(), 'tm-removal-'))
    const storage = new LocalStorage(dir)
    const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: testDb.pool.options.connectionString,
      PUBLIC_URL: 'http://localhost:3550', FILE_STORAGE_DIR: dir })
    app = buildApp(config, { db: testDb.db, schedule: false })
    await app.ready()
    let company = await createCompany(testDb, app)
    const service = new TaskService(testDb.db)
    const removal = new TaskRemovalService(testDb.db)
    const chats = new ChatService(testDb.db)
    const files = new AttachmentService(testDb.db, storage)
    const actor = async (who: Person): Promise<Actor> => (await loadActors(testDb.db, [company.ids[who]])).get(company.ids[who])!
    const make = async (who: Person = 'm1', extra: object = {}) => service.create(await actor(who), CreateTaskInput.parse({
      title: 'Удаление синтетической задачи', responsibleId: company.ids.e1, dueDate: '2099-12-20', ...extra,
    }))
    const dropTask = async (taskId: string, who: Person = 'm1') => {
      const me = await actor(who)
      const preview = await removal.preview(me, taskId)
      return removal.remove(me, taskId, preview.previewToken)
    }
    return { testDb, db: testDb.db, app, config, dir, storage, service, removal, chats, files, actor, make, dropTask, close,
      get company() { return company },
      reset: async () => {
        await testDb.pool.query('TRUNCATE task_tombstones,file_cleanup_outbox,users,units,offices,divisions CASCADE')
        company = await createCompany(testDb, app!)
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
export type RemovalFixture = Awaited<ReturnType<typeof removalFixture>>
