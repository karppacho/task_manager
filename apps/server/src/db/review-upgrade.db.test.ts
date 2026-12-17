import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder, runMigrations, type DbHandle } from './client'
import { TEST_DATABASE_URL } from '../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('0019 upgrades populated legacy storage', () => {
  it('preserves old rows and relationships, supplies defaults and leaves reserved memberships empty', async () => {
    const url = new URL(TEST_DATABASE_URL!)
    if (url.hostname !== '127.0.0.1' || url.port !== '5433') throw new Error('Tests require explicit127.0.0.1:5433')
    const database = `tasks_test_review_upgrade_${randomBytes(6).toString('hex')}`
    const admin = new pg.Client({ connectionString: url.toString() })
    const temporaryRoot = realpathSync(tmpdir())
    const legacyFolder = mkdtempSync(join(temporaryRoot, 'tm-urgent09-upgrade-'))
    let handle: DbHandle | undefined
    let created = false
    try {
      const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as {
        entries: { idx: number; tag: string }[]
      }
      journal.entries = journal.entries.filter(entry => entry.idx < 19)
      expect(journal.entries.at(-1)?.tag).toBe('0018_permanent_task_removal')
      mkdirSync(join(legacyFolder, 'meta'))
      writeFileSync(join(legacyFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(legacyFolder, `${entry.tag}.sql`))

      await admin.connect()
      await admin.query(`CREATE DATABASE ${database}`)
      created = true
      url.pathname = `/${database}`
      handle = createDb(url.toString(), { max: 1 })
      // The same real SQL/migrator as production, with the journal bounded before 0019.
      await migrate(handle.db, { migrationsFolder: legacyFolder })
      const owner = (await handle.pool.query<{ id: string }>(`INSERT INTO users (login, first_name, last_name, role, is_admin)
        VALUES ('legacy.owner', 'Legacy', 'Owner', 'owner', true) RETURNING id`)).rows[0]!.id
      const responsible = (await handle.pool.query<{ id: string }>(`INSERT INTO users (login, first_name, last_name)
        VALUES ('legacy.responsible', 'Legacy', 'Responsible') RETURNING id`)).rows[0]!.id
      const coexecutor = (await handle.pool.query<{ id: string }>(`INSERT INTO users (login, first_name, last_name)
        VALUES ('legacy.coexecutor', 'Legacy', 'Coexecutor') RETURNING id`)).rows[0]!.id
      for (const [status, cancelled] of [['new', false], ['in_progress', false], ['done', false], ['done', true]] as const) {
        const taskId = (await handle.pool.query<{ id: string }>(`INSERT INTO tasks
          (title, description, author_id, responsible_id, status, due_date, cancelled, completed_at)
          VALUES ($1, 'Legacy description', $2, $3, $4, '2026-11-10', $5, $6) RETURNING id`,
        [`Legacy ${status} ${cancelled}`, owner, responsible, status, cancelled, status === 'done' ? '2026-11-09T10:00:00Z' : null])).rows[0]!.id
        await handle.pool.query('INSERT INTO task_coexecutors (task_id, user_id) VALUES ($1, $2)', [taskId, coexecutor])
        await handle.pool.query(`INSERT INTO task_events (task_id, actor_id, type, payload)
          VALUES ($1, $2, 'task_created', '{"legacy":true}')`, [taskId, owner])
      }
      const oldRows = async (table: 'users' | 'tasks' | 'task_events' | 'task_coexecutors', order: string) =>
        (await handle!.pool.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY ${order}`)).rows.map(item => item.row)
      const before = {
        users: await oldRows('users', 'id'), tasks: await oldRows('tasks', 'id'),
        events: await oldRows('task_events', 'id'), coexecutors: await oldRows('task_coexecutors', 'task_id, user_id'),
      }
      expect(before.tasks).toHaveLength(4)
      expect(before.tasks.every(task => !('require_result_comment' in task))).toBe(true)

      await runMigrations(handle.db)
      const afterTasks = await oldRows('tasks', 'id')
      const legacyTasks = afterTasks.map(task => {
        const { require_result_comment, result_comment, last_submitted_at, ...legacy } = task
        expect({ require_result_comment, result_comment, last_submitted_at }).toEqual({
          require_result_comment: false, result_comment: null, last_submitted_at: null,
        })
        return legacy
      })
      expect(legacyTasks).toEqual(before.tasks)
      expect(await oldRows('users', 'id')).toEqual(before.users)
      expect(await oldRows('task_events', 'id')).toEqual(before.events)
      expect(await oldRows('task_coexecutors', 'task_id, user_id')).toEqual(before.coexecutors)
      expect((await handle.pool.query('SELECT * FROM task_observers')).rows).toEqual([])
      expect((await handle.pool.query('SELECT * FROM task_attention')).rows).toEqual([])
    } finally {
      try {
        handle?.pool.on('error', () => {})
        await handle?.close()
        if (created) {
          await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
          const remaining = await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database])
          expect(remaining.rows).toEqual([])
          console.info(`Private upgrade database dropped and confirmed absent: ${database}`)
        }
      } finally {
        await admin.end()
        // Only this test's known, freshly created temporary directory is removable.
        if (dirname(realpathSync(legacyFolder)) !== temporaryRoot || !basename(legacyFolder).startsWith('tm-urgent09-upgrade-') || resolve(legacyFolder) !== realpathSync(legacyFolder)) {
          throw new Error(`Unexpected temporary migration folder: ${legacyFolder}`)
        }
        rmSync(legacyFolder, { recursive: true, force: true })
      }
    }
  }, 60000)
})
