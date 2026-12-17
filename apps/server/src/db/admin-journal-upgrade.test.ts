import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder, runMigrations, type DbHandle } from './client'
import { auditDatabase, TEST_DATABASE_URL } from '../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('0022 provenance upgrade of populated0021 on private Postgres5433', () => {
  it('preserves historical rows as null source and keeps the journal append-only', async () => {
    const url = new URL(TEST_DATABASE_URL!)
    if (url.hostname !== '127.0.0.1' || url.port !== '5433') throw Error('Private5433 required')
    const database = `tasks_test_journal_upgrade_${randomBytes(6).toString('hex')}`
    const temporaryRoot = realpathSync(tmpdir())
    const oldFolder = mkdtempSync(join(temporaryRoot, 'tm-journal-upgrade-'))
    const admin = new pg.Client({ connectionString: url.toString() })
    let handle: DbHandle | undefined, created = false
    await admin.connect()
    try {
      const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 21)
      mkdirSync(join(oldFolder, 'meta'))
      writeFileSync(join(oldFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(oldFolder, `${entry.tag}.sql`))
      await admin.query(`CREATE DATABASE ${database}`); created = true
      auditDatabase(database, 'created')
      url.pathname = `/${database}`
      handle = createDb(url.toString(), { max: 2 })
      await migrate(handle.db, { migrationsFolder: oldFolder })
      await handle.pool.query("INSERT INTO admin_journal(actor_name,action,target_kind,target_name,basis,before,after) VALUES('Historical actor','user_updated','user','Historical target','право 3','{\"firstName\":\"Before\"}','{\"firstName\":\"After\"}')")
      const before = (await handle.pool.query('SELECT * FROM admin_journal')).rows[0]
      await runMigrations(handle.db)
      expect((await handle.pool.query('SELECT * FROM admin_journal')).rows).toEqual([{ ...before, via: null }])
      await handle.pool.query("INSERT INTO admin_journal(actor_name,via,action,target_kind,target_name,basis) VALUES('New actor','ChatGPT','user_updated','user','New target','право 3')")
      expect((await handle.pool.query('SELECT via FROM admin_journal ORDER BY id')).rows).toEqual([{ via: null }, { via: 'ChatGPT' }])
      await expect(handle.pool.query("UPDATE admin_journal SET via='Changed' WHERE id=$1", [before.id])).rejects.toThrow()
      await expect(handle.pool.query('DELETE FROM admin_journal WHERE id=$1', [before.id])).rejects.toThrow()
      await runMigrations(handle.db)
      expect((await handle.pool.query('SELECT count(*)::int AS n FROM admin_journal')).rows[0].n).toBe(2)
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
        if (dirname(realpathSync(oldFolder)) !== temporaryRoot || !basename(oldFolder).startsWith('tm-journal-upgrade-')) throw Error('Unsafe temporary path')
        rmSync(oldFolder, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
