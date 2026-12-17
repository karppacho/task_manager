import { buildEmployeeTasksModel, buildOrg, EmployeeTasksReadInput, type EmployeeTasksReadResponse } from '@task-manager/shared/model'
import type { Db } from '../../db/client'
import { apiError } from '../../http/errors'
import { hasCurrentWebAccess } from '../auth/web-refresh'
import { loadUserDtos } from '../org/org'
import { loadRating } from '../rating/service'
import { loadActors } from '../rights/actor'
import type { ServiceActor } from '../rights/service-actor'
import { isUuid, keepVisible, loadBareTasks } from '../tasks/repository'

/**
 * All fields describe one read-only snapshot. A revocation committed before the first read
 * applies; a concurrent later change follows normal snapshot-read semantics. No row/advisory
 * locks: the existing operational currentActor guard takes row locks, unsuitable for READ ONLY.
 * loadActors and hasCurrentWebAccess remain the canonical rights/session rules here.
 */
export async function readEmployeeTasks(
  db: Db,
  actor: ServiceActor,
  input: EmployeeTasksReadInput,
  now = new Date(),
): Promise<EmployeeTasksReadResponse> {
  const query = EmployeeTasksReadInput.parse(input)
  return db.transaction(async (tx) => {
    const fresh = (await loadActors(tx, [actor.id])).get(actor.id)
    if (!fresh) throw apiError(401, 'unauthorized')
    // Property presence matters: {sessionId: undefined} must not become a credential-free actor.
    if ('sessionId' in actor) {
      if (typeof actor.sessionId !== 'string' || !isUuid(actor.sessionId) ||
          (actor.webTokenId !== undefined && (typeof actor.webTokenId !== 'string' || !isUuid(actor.webTokenId))) ||
          !await hasCurrentWebAccess(tx, { id: actor.id, sessionId: actor.sessionId, webTokenId: actor.webTokenId }, now)) {
        throw apiError(401, 'unauthorized')
      }
    }
    // One existing batch user projection, including disabled people as in /directory.
    const people = await loadUserDtos(tx)
    const knownIds = new Set(people.map((person) => person.id))
    const employeeIds = [...new Set(query.employeeIds ?? people.map((person) => person.id))]
    if (employeeIds.some((id) => !knownIds.has(id))) throw apiError(404, 'not_found')
    const org = buildOrg(people)
    // Three fixed bare-task queries, full history and every family member. Slicing by employee
    // or status before keepVisible would lose parent/child context or leak a hidden sibling.
    const visible = keepVisible(fresh, await loadBareTasks(tx), org)
    const model = buildEmployeeTasksModel(visible, employeeIds, fresh.id, query.state, now)
    const rating = await loadRating(tx, 'week', undefined, now, org.viewerScopeOf(fresh.id))
    const ranked = new Map(rating.rows.map((row) => [row.userId, { score: row.points, place: row.place }]))
    return { ...model, employees: model.employees.map((row) => ({ ...row, weeklyRating: ranked.get(row.employeeId) ?? null })) }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
}
