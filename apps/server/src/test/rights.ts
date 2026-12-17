import type { AdminRight, RightsMap } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { offices, units, users } from '../db/schema'

// Admin rights, departments and offices for tests (wave C), next to test/company.ts.

/** The person's own settings, replacing what was there: { right: true | false }; a missing right follows the department. */
export async function grantPerson(db: Db, userId: string, rights: RightsMap): Promise<void> {
  await db.update(users).set({ adminRights: rights }).where(eq(users.id, userId))
}

/** The department's rights, replacing what was there. */
export async function grantUnit(db: Db, unitId: string, rights: readonly AdminRight[]): Promise<void> {
  await db
    .update(units)
    .set({ adminRights: Object.fromEntries(rights.map((right) => [right, true])) })
    .where(eq(units.id, unitId))
}

export async function makeUnit(db: Db, name: string): Promise<string> {
  const [row] = await db.insert(units).values({ name }).returning({ id: units.id })
  return row!.id
}

export async function makeOffice(db: Db, name: string): Promise<string> {
  const [row] = await db.insert(offices).values({ name }).returning({ id: offices.id })
  return row!.id
}

/** Puts the person into a department and/or an office (null takes them out). */
export async function place(db: Db, userId: string, where: { unitId?: string | null; officeId?: string | null }): Promise<void> {
  await db.update(users).set(where).where(eq(users.id, userId))
}
