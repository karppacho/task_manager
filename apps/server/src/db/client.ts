import { fileURLToPath } from 'node:url'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import pg from 'pg'
import * as schema from './schema'

export type Db = NodePgDatabase<typeof schema>

export interface DbHandle {
  db: Db
  pool: pg.Pool
  close: () => Promise<void>
}

export function createDb(databaseUrl: string, options: { max?: number } = {}): DbHandle {
  // A request waits at most 5 s for a connection while the database is down, then gets an error instead of hanging.
  const pool = new pg.Pool({ connectionString: databaseUrl, max: options.max ?? 10, connectionTimeoutMillis: 5000 })
  const db = drizzle(pool, { schema })
  return { db, pool, close: () => pool.end() }
}

/**
 * An idle connection that Postgres drops (restart, Docker restart) is reported on the pool, and an unheard 'error'
 * event kills the process. Logged instead; the pool opens a fresh connection for the next query.
 */
export function logPoolErrors(pool: pg.Pool, log: { error: (obj: object, msg: string) => void }): void {
  pool.on('error', (error) => log.error({ err: error }, 'database connection lost'))
}

/** apps/server/drizzle — generated SQL migrations. */
export const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))

export async function runMigrations(db: Db): Promise<void> {
  await migrate(db, { migrationsFolder })
}
