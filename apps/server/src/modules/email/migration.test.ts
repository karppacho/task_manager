import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import { describe, expect, it } from 'vitest'
import { createDb, migrationsFolder } from '../../db/client'
import { TEST_DATABASE_URL } from '../../test/test-db'

describe.skipIf(!TEST_DATABASE_URL)('recovery-email migration0020 on private Postgres5433', () => {
  it('adds empty private tables to a populated0019 database without changing any old row', async () => {
    const base = new URL(TEST_DATABASE_URL!)
    assert.equal(base.hostname, '127.0.0.1')
    assert.equal(base.port, '5433')
    const database = `tasks_test_email_migration_${randomBytes(6).toString('hex')}`
    const admin = new pg.Client({ connectionString: base.toString() })
    const temporary = mkdtempSync(join(tmpdir(), 'task-manager-email-migration-'))
    let created = false
    let handle: ReturnType<typeof createDb> | undefined
    await admin.connect()
    try {
      await admin.query(`CREATE DATABASE ${database}`)
      created = true
      base.pathname = `/${database}`
      handle = createDb(base.toString(), { max: 2 })
      const oldFolder = join(temporary, 'old-migrations')
      mkdirSync(join(oldFolder, 'meta'), { recursive: true })
      const journal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx <= 19)
      expect(journal.entries.at(-1).tag).toBe('0019_task_review_observers_attention')
      writeFileSync(join(oldFolder, 'meta/_journal.json'), JSON.stringify(journal))
      for (const entry of journal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(oldFolder, `${entry.tag}.sql`))
      await migrate(handle.db, { migrationsFolder: oldFolder })
      const userId = randomUUID()
      await handle.pool.query(`INSERT INTO users(id,login,first_name,last_name,email,password_hash,totp_enabled,totp_secret_enc)
        VALUES($1,'legacy_email','Legacy','Account','legacy-contact@example.test','old-password-hash',true,'old-encrypted-secret')`, [userId])
      await handle.pool.query(`INSERT INTO tasks(title,author_id,responsible_id,due_date) VALUES('Existing task',$1,$1,'2026-11-10')`, [userId])
      await handle.pool.query(`INSERT INTO recovery_codes(user_id,code_hash) VALUES($1,'old-recovery-hash')`, [userId])
      await handle.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,'old-session-hash',now()+interval '1 hour')`, [userId])
      const oldTables = (await handle.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map((row) => row.tablename as string)
      const snapshot = async () => {
        const result: Record<string, string[]> = {}
        for (const table of oldTables) {
          const quoted = '"' + table.replaceAll('"', '""') + '"'
          result[table] = (await handle!.pool.query(`SELECT to_jsonb(t) AS data FROM ${quoted} t`)).rows.map((row) => JSON.stringify(row.data)).sort()
        }
        return result
      }
      const before = await snapshot()
      // Exercise this migration's boundary, independently of subsequent additive migrations.
      const currentJournal = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'))
      currentJournal.entries = currentJournal.entries.filter((entry: { idx: number }) => entry.idx <= 20)
      const currentFolder = join(temporary, 'current-migrations')
      mkdirSync(join(currentFolder, 'meta'), { recursive: true })
      writeFileSync(join(currentFolder, 'meta/_journal.json'), JSON.stringify(currentJournal))
      for (const entry of currentJournal.entries) copyFileSync(join(migrationsFolder, `${entry.tag}.sql`), join(currentFolder, `${entry.tag}.sql`))
      await migrate(handle.db, { migrationsFolder: currentFolder })
      expect(await snapshot()).toEqual(before)
      for (const table of ['recovery_emails', 'email_verifications']) expect((await handle.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0)
      expect((await handle.pool.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).rows[0].n).toBe(21)
      // Reapplying migrations is safe and cannot infer ownership from an old profile contact.
      await migrate(handle.db, { migrationsFolder: currentFolder })
      expect((await handle.pool.query('SELECT email FROM users WHERE id=$1', [userId])).rows[0].email).toBe('legacy-contact@example.test')
      expect((await handle.pool.query('SELECT count(*)::int AS n FROM recovery_emails')).rows[0].n).toBe(0)
    } finally {
      try {
        handle?.pool.on('error', () => {})
        await handle?.close()
        if (created) {
          await admin.query(`DROP DATABASE ${database} WITH (FORCE)`)
          expect((await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [database])).rows).toHaveLength(0)
        }
      } finally {
        await admin.end()
        const absolute = resolve(temporary)
        assert.ok(absolute.startsWith(resolve(tmpdir(), 'task-manager-email-migration-')))
        rmSync(absolute, { recursive: true, force: true })
      }
    }
  }, 60_000)
})
