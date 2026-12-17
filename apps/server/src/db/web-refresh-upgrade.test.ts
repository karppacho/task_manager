import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder, runMigrations, type DbHandle } from './client'
import { auditDatabase, TEST_DATABASE_URL } from '../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('0021 refresh migration on private Postgres5433', () => {
  it('preserves all populated0020 rows and absolute session deadlines, adding nullable metadata and an empty token table', async () => {
    const url = new URL(TEST_DATABASE_URL!)
    if (url.hostname !== '127.0.0.1' || url.port !== '5433') throw Error('Tests require explicit127.0.0.1:5433')
    const database = `tasks_test_refresh_upgrade_${randomBytes(6).toString('hex')}`
    const admin = new pg.Client({ connectionString: url.toString() })
    const temporaryRoot = realpathSync(tmpdir())
    const oldFolder = mkdtempSync(join(temporaryRoot, 'tm-refresh-upgrade-'))
    let handle: DbHandle | undefined
    let created = false
    await admin.connect()
    try {
      const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
      const latestMigrationCount = journal.entries.length
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 20)
      expect(journal.entries.at(-1).tag).toBe('0020_recovery_email')
      mkdirSync(join(oldFolder, 'meta'))
      writeFileSync(join(oldFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(oldFolder, `${entry.tag}.sql`))
      await admin.query(`CREATE DATABASE ${database}`)
      created = true
      auditDatabase(database, 'created')
      url.pathname = `/${database}`
      handle = createDb(url.toString(), { max: 2 })
      await migrate(handle.db, { migrationsFolder: oldFolder })
      const userId = (await handle.pool.query("INSERT INTO users(login,first_name,last_name,password_hash) VALUES('legacy_refresh','Legacy','Refresh','old-hash') RETURNING id")).rows[0].id
      await handle.pool.query("INSERT INTO sessions(user_id,token_hash,created_at,expires_at,user_agent) VALUES($1,'legacy-token-hash',now()-interval '29 days',now()+interval '1 hour','existing-device')", [userId])
      await handle.pool.query("INSERT INTO tasks(title,author_id,responsible_id,due_date) VALUES('Existing task',$1,$1,'2026-11-10')", [userId])
      await handle.pool.query("INSERT INTO recovery_emails(user_id,email,verified_at) VALUES($1,'confirmed@example.test',now())", [userId])
      const oldTables = (await handle.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename as string)
      const snapshot = async (after = false) => {
        const result: Record<string, string[]> = {}
        for (const table of oldTables) {
          const quoted = '"' + table.replaceAll('"', '""') + '"'
          const data = after && table === 'sessions' ? "to_jsonb(t)-'refresh_started_at'" : 'to_jsonb(t)'
          result[table] = (await handle!.pool.query(`SELECT ${data} AS data FROM ${quoted} t`)).rows.map(row => JSON.stringify(row.data)).sort()
        }
        return result
      }
      const before = await snapshot()
      await runMigrations(handle.db)
      expect(await snapshot(true)).toEqual(before)
      expect((await handle.pool.query('SELECT refresh_started_at FROM sessions')).rows).toEqual([{ refresh_started_at: null }])
      expect((await handle.pool.query('SELECT * FROM web_session_tokens')).rows).toEqual([])
      const count = (await handle.pool.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n
      expect(count).toBe(latestMigrationCount)
      await runMigrations(handle.db)
      expect(await snapshot(true)).toEqual(before)
    } finally {
      try {
        handle?.pool.on('error', () => {})
        await handle?.close()
        if (created) {
          await admin.query(`DROP DATABASE ${database} WITH (FORCE)`)
          expect((await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database])).rows).toEqual([])
          auditDatabase(database, 'dropped')
        }
      } finally {
        await admin.end()
        if (dirname(realpathSync(oldFolder)) !== temporaryRoot || !basename(oldFolder).startsWith('tm-refresh-upgrade-') || resolve(oldFolder) !== realpathSync(oldFolder)) throw Error('Unsafe temporary path')
        rmSync(oldFolder, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
