import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { asc } from 'drizzle-orm'
import { divisions, offices, unitDivisions, units, userDivisions, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { Conn } from '../tasks/repository'

// Short-lived, process-local approval proofs. Restarting the process safely requires a new preview.
const key = randomBytes(32)
export const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sign = (actorId: string, kind: string, source: string, request: unknown, expires: number) =>
  createHmac('sha256', key).update(JSON.stringify([actorId, kind, source, request, expires])).digest('hex')
export function previewToken(actorId: string, kind: string, source: string, request: unknown): string {
  const expires = Date.now() + 10 * 60_000
  return `${expires}.${sign(actorId, kind, source, request, expires)}`
}
export function verifyPreview(token: string, actorId: string, kind: string, source: string, request: unknown): void {
  const [time, signature, ...rest] = token.split('.')
  const expires = Number(time)
  const expected = sign(actorId, kind, source, request, expires)
  if (rest.length || !Number.isSafeInteger(expires) || expires < Date.now() || !signature ||
      !/^[a-f0-9]{64}$/.test(signature) || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    throw apiError(409, 'stale_preview', { message: 'Структура, права или состав изменились: получите новый предварительный просмотр' })
  }
}

/** Only read under the EXCLUSIVE organization lock. Never includes password/contact/session data. */
export async function structureSource(conn: Conn) {
  const people = await conn.select({ id: users.id, role: users.role, firstName: users.firstName, lastName: users.lastName, jobTitle: users.jobTitle,
    managerId: users.managerId, unitId: users.unitId, officeId: users.officeId, disabledAt: users.disabledAt,
    isAdmin: users.isAdmin, adminRights: users.adminRights, taskVisibilityScope: users.taskVisibilityScope,
    divisionScope: users.divisionScope }).from(users).orderBy(asc(users.id))
  const departments = await conn.select().from(units).orderBy(asc(units.id))
  const divisionRows = await conn.select().from(divisions).orderBy(asc(divisions.id))
  const employeeLinks = await conn.select().from(userDivisions).orderBy(asc(userDivisions.userId), asc(userDivisions.divisionId))
  const departmentLinks = await conn.select().from(unitDivisions).orderBy(asc(unitDivisions.unitId), asc(unitDivisions.divisionId))
  const officeRows = await conn.select({ id: offices.id, name: offices.name }).from(offices).orderBy(asc(offices.id))
  const source = fingerprint([people, departments, divisionRows, employeeLinks, departmentLinks, officeRows])
  return { people, departments, divisionRows, employeeLinks, departmentLinks, source }
}
export type StructureSource = Awaited<ReturnType<typeof structureSource>>
