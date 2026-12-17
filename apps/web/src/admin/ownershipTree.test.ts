import { describe, expect, it } from 'vitest'
import { ownershipTree } from './ownershipTree'
import { annaId, company, irinaId, ownerId, ownershipPreview, pavelId, person } from './ownershipTestSupport'

describe('authoritative ownership tree', () => {
  it('includes descendants whose level changes while preserving their stored manager', () => {
    const preview = ownershipPreview(), users = company(), after = ownershipTree(preview, users, true)
    expect(preview.treeChanges.find(row => row.userId === pavelId)).toMatchObject({
      managerIdBefore: annaId, managerIdAfter: annaId, levelBefore: 2, levelAfter: 1,
    })
    expect(after.find(row => row.id === pavelId)).toMatchObject({ managerId: annaId, level: 1 })
    expect(after.find(row => row.id === irinaId)).toMatchObject({ managerId: ownerId, level: 2 })
    expect(after.find(row => row.id === ownerId)).toMatchObject({ managerId: annaId, admin: true, owner: false })
    expect(after.find(row => row.id === annaId)).toMatchObject({ managerId: null, owner: true })
    expect(users[0]!.role).toBe('owner')
  })
  it('retains a genuinely unchanged disabled descendant omitted by a sparse delta', () => {
    const historicalId = '10000000-0000-4000-8000-000000000005'
    const disabledId = '10000000-0000-4000-8000-000000000006'
    const users = [...company(), person(historicalId, { managerId: null }),
      person(disabledId, { managerId: historicalId, disabled: true })]
    const preview = ownershipPreview(annaId, users)
    expect(preview.treeChanges.find(row => row.userId === historicalId)).toMatchObject({
      managerIdBefore: ownerId, managerIdAfter: annaId, levelBefore: 1, levelAfter: 1,
    })
    expect(preview.treeChanges.some(row => row.userId === disabledId)).toBe(false)
    for (const after of [false, true]) {
      expect(ownershipTree(preview, users, after).find(row => row.id === disabledId)).toMatchObject({
        managerId: historicalId, level: 2, disabled: true,
      })
    }
  })
  it('emits each changed person once for an alternative recipient', () => {
    const preview = ownershipPreview(irinaId)
    expect(new Set(preview.treeChanges.map(row => row.userId)).size).toBe(preview.treeChanges.length)
    expect(ownershipTree(preview, company(), true).find(row => row.id === irinaId)).toMatchObject({ managerId: null, level: 0, owner: true })
  })
  it('uses one preview snapshot when a same-level descendant moved after the directory read', () => {
    const h = 'historical-h', k = 'historical-k', d = 'descendant'
    const directory = [...company(), person(h, { managerId: null }), person(k, { managerId: null }),
      person(d, { firstName: 'Old name', managerId: h, jobTitle: 'Old title' })]
    const current = directory.map(user => user.id === d ? { ...user, firstName: 'Current name', managerId: k, jobTitle: 'Current title', isAdmin: true } : user)
    const preview = ownershipPreview(annaId, current)
    // Its manager and level do not change during ownership transfer: the legacy delta deliberately omits it.
    expect(preview.treeChanges.some(row => row.userId === d)).toBe(false)
    for (const after of [false, true]) expect(ownershipTree(preview, directory, after).find(row => row.id === d)).toMatchObject({
      managerId: k, level: 2, name: 'Current name', jobTitle: 'Current title', admin: true,
    })
  })
  it('uses effective DTO links and levels for historical empty stored managers', () => {
    const users = company(); users[3]!.managerId = null
    const preview = ownershipPreview(annaId, users)
    expect(ownershipTree(preview, users, false).find(row => row.id === irinaId)?.managerId).toBe(ownerId)
    expect(ownershipTree(preview, users, true).find(row => row.id === irinaId)).toMatchObject({ managerId: annaId, level: 1 })
    expect(users[3]!.managerId).toBeNull()
  })
  it('retains explicit nulls and names from snapshot rows missing in the directory', () => {
    const preview = ownershipPreview(); preview.treeSnapshot!.push({ userId: 'historical', name: 'Историческая строка', jobTitle: '', disabled: false,
      before: { managerId: null, level: 0, role: 'member', isAdmin: false }, after: { managerId: annaId, level: 1, role: 'member', isAdmin: false } })
    expect(ownershipTree(preview, company(), false).find(row => row.id === 'historical')).toMatchObject({ managerId: null, name: 'Историческая строка', level: 0 })
  })
  it('keeps disabled descendants in the shown structure while they cannot be recipients', () => {
    const users = company(); users[2]!.disabled = true
    expect(ownershipTree(ownershipPreview(annaId, users), users, true).find(row => row.id === pavelId)).toMatchObject({ disabled: true, managerId: annaId })
  })
  it('refuses to reconstruct a missing snapshot from an older directory or sparse delta', () => {
    const preview = ownershipPreview(); delete preview.treeSnapshot
    expect(() => ownershipTree(preview, company(), true)).toThrow('complete tree snapshot')
  })
})
