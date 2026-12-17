import { asc, sql } from 'drizzle-orm'
import { users } from '../../db/schema'
import type { Conn } from '../tasks/repository'

// Organization writers take EXCLUSIVE first, task writers SHARED first. Never upgrade a shared lock.
// Transaction-scoped: no network/file IO or human confirmation while holding it.
const STRUCTURE_LOCK = 2026110601
export async function lockStructure(conn: Conn, mode: 'read' | 'write'): Promise<void> {
  await conn.execute(mode === 'read'
    ? sql`select pg_advisory_xact_lock_shared(${STRUCTURE_LOCK})`
    : sql`select pg_advisory_xact_lock(${STRUCTURE_LOCK})`)
}

/** Must be the first lock in organization/rights transactions; id order remains stable. */
export async function lockAllUsers(conn: Conn): Promise<void> {
  await lockStructure(conn, 'write')
  await conn.select({ id: users.id }).from(users).orderBy(asc(users.id)).for('update')
}
