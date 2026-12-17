import { describe, expect, it } from 'vitest'
import { buildOrg, isDirector, type OrgPerson } from './org'
import { COMPANY_ORG } from './testing'

const p = (id: string, managerId: string | null, extra: Partial<OrgPerson> = {}): OrgPerson => ({
  id,
  role: 'member',
  managerId,
  disabled: false,
  ...extra,
})

describe('buildOrg on the test company', () => {
  const org = COMPANY_ORG

  it('knows the owner and the levels', () => {
    expect(org.ownerId).toBe('O')
    expect(['O', 'D1', 'M1', 'E1', 'Z', 'L2', 'ADM'].map(org.levelOf)).toEqual([0, 1, 2, 3, 1, 2, 3])
  })

  it('someone without a manager hangs under the owner', () => {
    expect(org.managerOf('Z')).toBe('O')
    expect(org.reportsOf('O')).toEqual(expect.arrayContaining(['D1', 'D2', 'Z']))
  })

  it('a subtree is the person and everyone below, disabled people included', () => {
    expect([...org.subtreeOf('D1')].sort()).toEqual(['D1', 'E1', 'E2', 'L2', 'M1', 'X'])
    expect([...org.subtreeOf('E1')]).toEqual(['E1'])
    expect(org.subtreeOf('O').size).toBe(12)
  })

  it('isBelow is strict', () => {
    expect(org.isBelow('E1', 'D1')).toBe(true)
    expect(org.isBelow('D1', 'E1')).toBe(false)
    expect(org.isBelow('D1', 'D1')).toBe(false)
    expect(org.isBelow('E3', 'D1')).toBe(false)
  })

  it('wouldCycle: under yourself or under someone below you', () => {
    expect(org.wouldCycle('D1', 'D1')).toBe(true)
    expect(org.wouldCycle('D1', 'E1')).toBe(true)
    expect(org.wouldCycle('E1', 'D2')).toBe(false)
    expect(org.wouldCycle('M1', 'M2')).toBe(false)
  })

  it('activity', () => {
    expect(org.isActive('E1')).toBe(true)
    expect(org.isActive('X')).toBe(false)
    expect(org.isActive('nobody')).toBe(false)
  })

  it('directors are the owner\'s direct reports', () => {
    expect(['D1', 'D2', 'Z', 'M1', 'O'].filter((id) => isDirector(org, id))).toEqual(['D1', 'D2', 'Z'])
  })
})

describe('buildOrg on damaged data', () => {
  const owner = p('O', null, { role: 'owner' })

  it('a manager missing from the list counts as the owner', () => {
    const org = buildOrg([owner, p('A', 'ghost')])
    expect(org.managerOf('A')).toBe('O')
    expect(org.levelOf('A')).toBe(1)
  })

  it('a self-reference counts as the owner', () => {
    expect(buildOrg([owner, p('A', 'A')]).managerOf('A')).toBe('O')
  })

  it('a loop is broken under the owner and nothing hangs', () => {
    const org = buildOrg([owner, p('A', 'B'), p('B', 'C'), p('C', 'A')])
    for (const id of ['A', 'B', 'C']) {
      expect(org.levelOf(id)).toBeGreaterThan(0)
      expect(org.subtreeOf('O').has(id)).toBe(true)
    }
    expect([org.managerOf('A'), org.managerOf('B'), org.managerOf('C')]).toContain('O')
  })

  it('the owner never gets a manager', () => {
    expect(buildOrg([{ ...owner, managerId: 'A' }, p('A', 'O')]).managerOf('O')).toBeNull()
  })

  it('without an owner, roots are level 1', () => {
    const org = buildOrg([p('A', null), p('B', 'A')])
    expect(org.ownerId).toBeNull()
    expect([org.levelOf('A'), org.levelOf('B')]).toEqual([1, 2])
  })

  it('an unknown id is level 1 and only itself', () => {
    const org = buildOrg([owner])
    expect(org.levelOf('nobody')).toBe(1)
    expect([...org.subtreeOf('nobody')]).toEqual(['nobody'])
  })

  it('a deep chain does not grow the stack', () => {
    const people = [owner, ...Array.from({ length: 5000 }, (_, i) => p(`u${i}`, i === 0 ? 'O' : `u${i - 1}`))]
    expect(buildOrg(people).levelOf('u4999')).toBe(5000)
  })
})
