import { ADMIN_RIGHTS, type AdminRight, type JournalAction, type JournalTargetKind } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import { adminJournal, offices, units, users } from '../../db/schema'
import type { Conn } from '../tasks/repository'
import { mcpExecution, recordMcpExecution } from '../../mcp/execution'

/**
 * The admin journal: who, when, what it was and what it became (admin.ts, JournalEntryDto). Written in the same
 * transaction as the change, so a rolled-back change leaves no entry and a change never goes without one. The table is
 * append-only (triggers in migration 0011); there are no routes that change or delete entries.
 */

export interface JournalWrite {
  actor: { id: string; name: string }
  action: JournalAction
  target: { kind: JournalTargetKind; id: string | null; name: string }
  /** Only what changed (admin.ts lists the fields per action). */
  before?: Record<string, unknown> | null
  after?: Record<string, unknown> | null
  /** What allowed it: basisOf('manage_units'), basisOf('tree'), basisOf('owner'). */
  basis: string
}

/** Keys that never reach the journal, whatever an action passes along. */
const SECRET = /password|hash|token|secret|totp|recovery/i

function clean(value: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!value) return null
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET.test(key)))
}

export async function record(tx: Conn, entry: JournalWrite): Promise<void> {
  const execution = mcpExecution.getStore()
  await tx.insert(adminJournal).values({
    actorId: entry.actor.id,
    actorName: entry.actor.name,
    via: execution?.userId === entry.actor.id ? execution.via ?? null : null,
    action: entry.action,
    targetKind: entry.target.kind,
    targetId: entry.target.id,
    targetName: entry.target.name,
    before: clean(entry.before),
    after: clean(entry.after),
    basis: entry.basis,
  })
  // Same commit as the operation: a lost final response must never repeat an administrative mutation.
  await recordMcpExecution(tx, [])
}

/** What allowed an action: a right, the tree (a manager over their people), «Администратор» (not a right: the switch itself) or the owner. */
export type Basis = AdminRight | 'tree' | 'admin' | 'owner'

/**
 * The journal's words for what allowed an action: «право 6», «по структуре» (a manager over their people),
 * «администратор» (what only an administrator does, like resetting the sign-in of an account in use), «собственник».
 */
export function basisOf(source: Basis): string {
  if (source === 'tree') return 'по структуре'
  if (source === 'admin') return 'администратор'
  if (source === 'owner') return 'собственник'
  return `право ${ADMIN_RIGHTS.find((right) => right.key === source)!.number}`
}

/**
 * One action that needed several powers (a card edit touching the name and the department): «по структуре, право 2,
 * право 3» — the tree first, then the rights by their numbers. The owner's word covers all.
 */
export function basisOfAll(sources: readonly Basis[]): string {
  if (sources.includes('owner')) return basisOf('owner')
  const rights = ADMIN_RIGHTS.filter((right) => sources.includes(right.key)).map((right) => right.key)
  const first = (['tree', 'admin'] as const).filter((source) => sources.includes(source))
  return [...first, ...rights].map(basisOf).join(', ')
}

/** The basis of a right the actor used: the owner is not asked for a right, they act as the owner. */
export function rightBasis(actor: { role: string }, right: AdminRight): Basis {
  return actor.role === 'owner' ? 'owner' : right
}

/** «Имя Фамилия» of the one acting, as the journal keeps it (it outlives renames and the account). */
export async function journalActor(conn: Conn, actorId: string): Promise<{ id: string; name: string }> {
  return { id: actorId, name: (await userNameOf(conn, actorId)) ?? '' }
}

// Names as the journal keeps them: a snapshot, so an entry still reads right after the person is renamed or the department is gone.

export async function userNameOf(conn: Conn, id: string | null): Promise<string | null> {
  if (!id) return null
  const [row] = await conn.select({ firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, id))
  return row ? `${row.firstName} ${row.lastName}` : null
}

export async function unitNameOf(conn: Conn, id: string | null): Promise<string | null> {
  if (!id) return null
  const [row] = await conn.select({ name: units.name }).from(units).where(eq(units.id, id))
  return row?.name ?? null
}

export async function officeNameOf(conn: Conn, id: string | null): Promise<string | null> {
  if (!id) return null
  const [row] = await conn.select({ name: offices.name }).from(offices).where(eq(offices.id, id))
  return row?.name ?? null
}
