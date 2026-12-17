import { buildOrg, type OwnershipPreviewDto, type UserDto } from '@task-manager/shared/model'

/** Synthetic company shared by ownership tests and the isolated browser harness. */
export const ownerId = '10000000-0000-4000-8000-000000000001'
export const annaId = '10000000-0000-4000-8000-000000000002'
export const pavelId = '10000000-0000-4000-8000-000000000003'
export const irinaId = '10000000-0000-4000-8000-000000000004'
export function person(id: string, extra: Partial<UserDto> = {}): UserDto {
  return { id, login: id, firstName: id, lastName: '', role: 'member', managerId: ownerId,
    jobTitle: '', positionId: null, unitId: null, officeId: null, phone: null, email: null, lastLoginAt: null,
    isAdmin: false, disabled: false, avatarVersion: null, divisionScope: 'unspecified', divisionIds: [],
    headedUnitIds: [], workSchedule: null, ...extra }
}
export function company() {
  return [person(ownerId, { firstName: 'Олег', lastName: 'Леснов', role: 'owner', isAdmin: true, managerId: null }),
    person(annaId, { firstName: 'Анна', lastName: 'Ветрова', jobTitle: 'Руководитель сервиса' }),
    person(pavelId, { firstName: 'Павел', lastName: 'Примеров', managerId: annaId, jobTitle: 'Консультант' }),
    person(irinaId, { firstName: 'Ирина', lastName: 'Соколова', jobTitle: 'Руководитель продаж' })]
}
export function ownershipPreview(targetId = annaId, users = company()): OwnershipPreviewDto {
  const owner = users.find(user => user.role === 'owner')!
  const target = users.find(user => user.id === targetId)!
  const after = users.map(user => user.id === owner.id
    ? { ...user, role: 'member' as const, isAdmin: true, managerId: targetId }
    : user.id === targetId ? { ...user, role: 'owner' as const, isAdmin: true, managerId: null } : user)
  const beforeOrg = buildOrg(users), afterOrg = buildOrg(after)
  return { previewToken: 'synthetic-preview', oldOwner: { id: owner.id, name: `${owner.firstName} ${owner.lastName}` },
    newOwner: { id: target.id, name: `${target.firstName} ${target.lastName}` }, canConfirm: true, conflicts: [],
    accountChanges: [owner, target].map(user => ({ userId: user.id,
      before: { role: user.role, isAdmin: user.isAdmin, managerId: user.managerId, rights: {} },
      after: { role: user.id === ownerId ? 'member' : 'owner', isAdmin: true, managerId: user.id === ownerId ? targetId : null, rights: {} } })),
    treeSnapshot: users.map(user => {
      const changed = after.find(person => person.id === user.id)!
      return { userId: user.id, name: `${user.firstName} ${user.lastName}`.trim(), jobTitle: user.jobTitle, disabled: user.disabled,
        before: { managerId: beforeOrg.managerOf(user.id), level: beforeOrg.levelOf(user.id), role: user.role, isAdmin: user.isAdmin },
        after: { managerId: afterOrg.managerOf(user.id), level: afterOrg.levelOf(user.id), role: changed.role, isAdmin: changed.isAdmin } }
    }),
    treeChanges: users.filter(user => beforeOrg.managerOf(user.id) !== afterOrg.managerOf(user.id)
      || beforeOrg.levelOf(user.id) !== afterOrg.levelOf(user.id)).map(user => ({
        userId: user.id, name: `${user.firstName} ${user.lastName}`,
        managerIdBefore: beforeOrg.managerOf(user.id), managerIdAfter: afterOrg.managerOf(user.id),
        levelBefore: beforeOrg.levelOf(user.id), levelAfter: afterOrg.levelOf(user.id),
      })) }
}
