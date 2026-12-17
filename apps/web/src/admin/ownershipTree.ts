import type { OwnershipPreviewDto, UserDto } from '@task-manager/shared/model'

export interface OwnershipTreeNode { id: string; name: string; managerId: string | null; level: number; owner: boolean; changed: boolean; admin: boolean; jobTitle?: string; disabled?: boolean }

/** The directory belongs to an earlier read and must never supply links, labels or roles for an approval tree. */
export function ownershipTree(preview: OwnershipPreviewDto, _users: UserDto[], after: boolean): OwnershipTreeNode[] {
  if (!preview.treeSnapshot) throw new Error('Ownership preview requires a complete tree snapshot')
  const changes = new Map(preview.accountChanges.map(change => [change.userId, change]))
  return preview.treeSnapshot.map(person => {
    const state = person[after ? 'after' : 'before']
    return { id: person.userId, name: person.name, managerId: state.managerId, level: state.level,
      owner: state.role === 'owner', admin: state.isAdmin, changed: changes.has(person.userId),
      jobTitle: person.jobTitle, disabled: person.disabled }
  }).sort((a, b) => a.level - b.level || Number(b.owner) - Number(a.owner) || a.name.localeCompare(b.name, 'ru'))
}
