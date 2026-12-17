import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder } from '../../db/client'
import { auditDatabase, TEST_DATABASE_URL } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('company settings additive migration0024', () => {
  it('preserves populated0023 data and never resets the saved name on a repeated migration', async () => {
    const url = new URL(TEST_DATABASE_URL!)
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.port, '5433')
    const name = `tasks_test_company_migration_${randomBytes(6).toString('hex')}`
    const admin = new pg.Client({ connectionString: url.toString() })
    const temporary = mkdtempSync(join(tmpdir(), 'tm-company-migration-'))
    let created = false
    let handle: ReturnType<typeof createDb> | undefined
    await admin.connect()
    try {
      await admin.query(`CREATE DATABASE ${name}`)
      created = true
      auditDatabase(name, 'created')
      url.pathname = `/${name}`
      handle = createDb(url.toString(), { max: 2 })
      const beforeFolder = join(temporary, 'before')
      mkdirSync(join(beforeFolder, 'meta'), { recursive: true })
      const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 23)
      writeFileSync(join(beforeFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(beforeFolder, `${entry.tag}.sql`))
      await migrate(handle.db, { migrationsFolder: beforeFolder })
      const userId = randomUUID()
      await handle.pool.query(`INSERT INTO users(id,login,first_name,last_name,password_hash,totp_enabled,totp_secret_enc)
        VALUES($1,'company_legacy','Legacy','Company','old-password',true,'old-secret')`, [userId])
      await handle.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,'old-token',now()+interval '1 hour')`, [userId])
      await handle.pool.query(`INSERT INTO password_recovery_requests(email_hash) VALUES(repeat('a',64))`)
      const oldTables = (await handle.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename"))
        .rows.map(row => row.tablename as string)
      const snapshot = async () => {
        const rows: Record<string, string[]> = {}
        for (const table of oldTables) rows[table] = (await handle!.pool.query(`SELECT to_jsonb(t) AS data FROM "${table.replaceAll('"', '""')}" t`))
          .rows.map(row => JSON.stringify(row.data)).sort()
        return rows
      }
      const before = await snapshot()
      await migrate(handle.db, { migrationsFolder })
      expect(await snapshot()).toEqual(before)
      expect((await handle.pool.query('SELECT id, display_name FROM company_settings')).rows).toEqual([{ id: 1, display_name: 'Моя компания' }])
      await handle.pool.query("UPDATE company_settings SET display_name='Saved company', updated_by=$1", [userId])
      await migrate(handle.db, { migrationsFolder })
      expect((await handle.pool.query('SELECT display_name, updated_by FROM company_settings')).rows)
        .toEqual([{ display_name: 'Saved company', updated_by: userId }])
      expect(await snapshot()).toEqual(before)
      await expect(handle.pool.query('INSERT INTO company_settings(id) VALUES(2)')).rejects.toMatchObject({ code: '23514' })
    } finally {
      try {
        handle?.pool.on('error', () => {})
        await handle?.close()
        if (created) {
          await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
          expect((await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [name])).rows).toEqual([])
          auditDatabase(name, 'dropped')
        }
      } finally { await admin.end() }
      // The tiny migration fixture is retained with this test run's evidence until package acceptance.
    }
  }, 60_000)
})
