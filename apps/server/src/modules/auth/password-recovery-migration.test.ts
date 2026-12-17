import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder } from '../../db/client'
import { auditDatabase, TEST_DATABASE_URL } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('password-recovery migration0023 on private Postgres5433', () => {
  it('adds empty recovery requests to a populated0022 database, preserving every existing row', async () => {
    const base = new URL(TEST_DATABASE_URL!)
    assert.equal(base.hostname, '127.0.0.1')
    assert.equal(base.port, '5433')
    const database = `tasks_test_recovery_migration_${randomBytes(6).toString('hex')}`
    const admin = new pg.Client({ connectionString: base.toString() })
    const temporary = mkdtempSync(join(tmpdir(), 'task-manager-recovery-migration-'))
    let created = false
    let handle: ReturnType<typeof createDb> | undefined
    await admin.connect()
    try {
      await admin.query(`CREATE DATABASE ${database}`)
      created = true
      auditDatabase(database, 'created')
      base.pathname = `/${database}`
      handle = createDb(base.toString(), { max: 2 })
      function folder(boundary: number) {
        const path = join(temporary, String(boundary))
        mkdirSync(join(path, 'meta'), { recursive: true })
        const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
        journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= boundary)
        writeFileSync(join(path, 'meta/_journal.json'), JSON.stringify(journal))
        for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(path, `${entry.tag}.sql`))
        return path
      }
      await migrate(handle.db, { migrationsFolder: folder(22) })
      const userId = randomUUID()
      await handle.pool.query(`INSERT INTO users(id,login,first_name,last_name,email,password_hash,totp_enabled,totp_secret_enc)
        VALUES($1,'legacy_recovery','Legacy','Account','ordinary@example.test','old-password',true,'old-secret')`, [userId])
      await handle.pool.query(`INSERT INTO recovery_emails(user_id,email,verified_at) VALUES($1,'private@example.test',now())`, [userId])
      await handle.pool.query(`INSERT INTO email_verifications(user_id,email,token_hash,auth_fingerprint,expires_at)
        VALUES($1,'pending@example.test',repeat('a',64),'old-fingerprint',now()+interval '30 minutes')`, [userId])
      await handle.pool.query(`INSERT INTO recovery_codes(user_id,code_hash) VALUES($1,'old-recovery-hash')`, [userId])
      await handle.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,'old-session-hash',now()+interval '1 hour')`, [userId])
      await handle.pool.query(`INSERT INTO admin_journal(actor_id,actor_name,action,target_kind,basis,via)
        VALUES($1,'Legacy','user_updated','user','existing','mcp')`, [userId])
      const oldTables = (await handle.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename as string)
      const snapshot = async () => {
        const result: Record<string, string[]> = {}
        for (const table of oldTables) {
          const quoted = '"' + table.replaceAll('"', '""') + '"'
          result[table] = (await handle!.pool.query(`SELECT to_jsonb(t) AS data FROM ${quoted} t`)).rows.map(row => JSON.stringify(row.data)).sort()
        }
        return result
      }
      const before = await snapshot()
      const current = folder(23)
      await migrate(handle.db, { migrationsFolder: current })
      expect(await snapshot()).toEqual(before)
      expect((await handle.pool.query('SELECT count(*)::int AS n FROM password_recovery_requests')).rows[0].n).toBe(0)
      expect((await handle.pool.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n).toBe(24)
      await migrate(handle.db, { migrationsFolder: current })
      expect(await snapshot()).toEqual(before)
      await handle.pool.query(`INSERT INTO password_recovery_requests(email_hash) VALUES(repeat('b',64))`)
      await expect(handle.pool.query(`INSERT INTO password_recovery_requests(email_hash) VALUES('plaintext')`)).rejects.toMatchObject({ code: '23514' })
      await expect(handle.pool.query(`INSERT INTO password_recovery_requests(email_hash,token_hash) VALUES(repeat('c',64),repeat('d',64))`)).rejects.toMatchObject({ code: '23514' })
    } finally {
      try {
        handle?.pool.on('error', () => {})
        await handle?.close()
        if (created) {
          await admin.query(`DROP DATABASE ${database} WITH (FORCE)`)
          expect((await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database])).rows).toHaveLength(0)
          auditDatabase(database, 'dropped')
        }
      } finally {
        await admin.end()
        const absolute = resolve(temporary)
        assert.ok(absolute.startsWith(resolve(tmpdir(), 'task-manager-recovery-migration-')))
        rmSync(absolute, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
