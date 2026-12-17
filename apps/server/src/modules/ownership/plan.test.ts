import { describe, expect, it } from 'vitest'
import type { StructureSource } from '../structure/preview'
import { planOwnership } from './plan'

describe('ownership plan tree snapshot', () => {
  it('includes unchanged descendants and only public tree fields from the locked source', () => {
    const person = (id: string, managerId: string | null, extra = {}) => ({ id, managerId,
      role: 'member', firstName: id, lastName: 'Person', isAdmin: false, adminRights: {}, taskVisibilityScope: null,
      disabledAt: null, unitId: null, officeId: null, divisionScope: 'unspecified', jobTitle: 'Current title', ...extra })
    const source = { people: [person('owner', null, { role: 'owner', isAdmin: true }),
      person('target', 'owner'), person('h', null), person('k', null),
      person('d', 'k', { isAdmin: true, passwordHash: 'never-public', disabledAt: new Date(0) })],
      departments: [], divisionRows: [], employeeLinks: [], departmentLinks: [], source: 'locked-source' } as StructureSource
    const preview = planOwnership(source, 'owner', 'target')
    expect(preview.treeChanges.some(row => row.userId === 'd')).toBe(false)
    expect(preview.treeSnapshot).toHaveLength(source.people.length)
    expect(preview.treeSnapshot?.find(row => row.userId === 'd')).toEqual({ userId: 'd', name: 'd Person',
      jobTitle: 'Current title', disabled: true,
      before: { managerId: 'k', level: 2, role: 'member', isAdmin: true },
      after: { managerId: 'k', level: 2, role: 'member', isAdmin: true } })
    expect(JSON.stringify(preview)).not.toMatch(/passwordHash|never-public|adminRights|disabledAt/)
    expect(preview.treeSnapshot?.find(row => row.userId === 'owner')).toMatchObject({
      before: { managerId: null, level: 0, role: 'owner' }, after: { managerId: 'target', level: 1, role: 'member', isAdmin: true } })
  })
})
