import { buildOrg, type OwnershipPreviewDto, type OwnershipHeadConflict, type OwnershipAccountChange } from '@task-manager/shared/model'
import { apiError } from '../../http/errors'
import type { StructureSource } from '../structure/preview'

/** Preserves every personnel assignment except the two explicitly changed manager links. */
export function planOwnership(source: StructureSource, ownerId: string, targetId: string): Omit<OwnershipPreviewDto, 'previewToken'> {
  const owner = source.people.find((person) => person.id === ownerId)
  if (!owner || owner.role !== 'owner' || owner.disabledAt) throw apiError(403, 'forbidden')
  if (targetId === ownerId) throw apiError(400, 'validation', { message: 'Выберите другого сотрудника' })
  const target = source.people.find((person) => person.id === targetId)
  if (!target) throw apiError(404, 'not_found')
  if (target.disabledAt) throw apiError(409, 'conflict', { message: 'Отключённому сотруднику нельзя передать роль собственника' })

  const people = source.people.map((person) => person.id === ownerId
    ? { ...person, role: 'member' as const, isAdmin: true, managerId: targetId, adminRights: {} }
    : person.id === targetId ? { ...person, role: 'owner' as const, isAdmin: true, managerId: null, adminRights: {} } : person)
  const peopleAfter = new Map(people.map((person) => [person.id, person]))
  const before = buildOrg(source.people.map((person) => ({ ...person, disabled: person.disabledAt !== null })))
  const after = buildOrg(people.map((person) => ({ ...person, disabled: person.disabledAt !== null })))
  const conflicts: OwnershipHeadConflict[] = []
  for (const unit of source.departments) {
    if (!unit.headUserId) continue
    const userIds = people.filter((person) => person.disabledAt === null && person.unitId === unit.id && person.id !== unit.headUserId && !after.isBelow(person.id, unit.headUserId!)).map((person) => person.id)
    if (!after.isActive(unit.headUserId) || userIds.length) conflicts.push({
      unitId: unit.id, unitName: unit.name, headUserId: unit.headUserId, userIds,
      reason: after.isActive(unit.headUserId) ? 'outside_head' : 'inactive_head',
    })
  }
  const name = (person: StructureSource['people'][number]) => `${person.firstName} ${person.lastName}`
  const accountChanges: OwnershipAccountChange[] = [owner, target].map((person) => {
    const changed = peopleAfter.get(person.id)!
    return { userId: person.id,
      before: { role: person.role, isAdmin: person.isAdmin, managerId: person.managerId, rights: person.adminRights },
      after: { role: changed.role, isAdmin: changed.isAdmin, managerId: changed.managerId, rights: changed.adminRights } }
  })
  const treeChanges = source.people.filter((person) => before.managerOf(person.id) !== after.managerOf(person.id) || before.levelOf(person.id) !== after.levelOf(person.id)).map((person) => ({
    userId: person.id, name: name(person), managerIdBefore: before.managerOf(person.id), managerIdAfter: after.managerOf(person.id),
    levelBefore: before.levelOf(person.id), levelAfter: after.levelOf(person.id),
  }))
  const treeSnapshot = source.people.map((person) => {
    const changed = peopleAfter.get(person.id)!
    return { userId: person.id, name: name(person), jobTitle: person.jobTitle, disabled: person.disabledAt !== null,
      before: { managerId: before.managerOf(person.id), level: before.levelOf(person.id), role: person.role, isAdmin: person.isAdmin },
      after: { managerId: after.managerOf(person.id), level: after.levelOf(person.id), role: changed.role, isAdmin: changed.isAdmin } }
  })
  return { oldOwner: { id: owner.id, name: name(owner) }, newOwner: { id: target.id, name: name(target) },
    accountChanges, treeChanges, treeSnapshot, canConfirm: conflicts.length === 0, conflicts }
}
