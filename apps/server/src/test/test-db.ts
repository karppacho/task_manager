import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import { createDb, runMigrations, type DbHandle } from '../db/client'
import { seedReferenceData } from '../db/reference-data'

/**
 * The test cluster from docker-compose (`postgres-test`, port 5433), never the dev database; integration tests skip
 * when it is not configured.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL

export interface TestDb extends DbHandle {
  drop: () => Promise<void>
}

/** Optional local audit: exact private DB ownership, no connection strings or credentials. */
export function auditDatabase(database: string, state: 'created' | 'dropped'): void {
  if (!process.env.COMPANY_AUDIT_DIR) return
  mkdirSync(process.env.COMPANY_AUDIT_DIR, { recursive: true })
  appendFileSync(join(process.env.COMPANY_AUDIT_DIR, 'test-db-lifecycle.jsonl'), JSON.stringify({ database, state }) + '\n')
}

/** A throwaway database with migrations and reference data applied. Call drop() in afterAll. */
export async function createTestDb(): Promise<TestDb> {
  if (!TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is not set')
  const url = new URL(TEST_DATABASE_URL)
  if (url.hostname !== '127.0.0.1' || url.port !== '5433') throw new Error('Tests require explicit127.0.0.1:5433')
  const name = `tasks_test_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL })
  await admin.connect()
  await admin.query(`CREATE DATABASE ${name}`)
  url.pathname = `/${name}`
  const handle = createDb(url.toString(), { max: 4 })
  try {
    auditDatabase(name, 'created')
    await runMigrations(handle.db)
    await seedReferenceData(handle.db)
  } catch (error) {
    // The caller has not received the handle yet; teardown still owns exactly this freshly created DB.
    try {
      try { await handle.close() } finally {
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        auditDatabase(name, 'dropped')
      }
    } finally { await admin.end() }
    throw error
  }
  return {
    ...handle,
    drop: async () => {
      // pool.end() resolves before sockets finish closing; DROP ... WITH (FORCE) may then kill a
      // closing client, which the pool reports as an error. Expected during teardown.
      try {
        handle.pool.on('error', () => {})
        await handle.close()
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        const remaining = await admin.query('SELECT datname FROM pg_database WHERE datname=$1', [name])
        if (remaining.rowCount) throw Error(`Private test database was not dropped: ${name}`)
        auditDatabase(name, 'dropped')
      } finally { await admin.end() }
    },
  }
}
