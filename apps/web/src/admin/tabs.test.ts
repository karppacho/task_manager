import { describe, expect, it } from 'vitest'
import { ADMIN_RIGHT_KEYS, canSeeAdminSection, type AdminRight, type RightsHolder } from '@task-manager/shared/model'
import { adminTabsFor, currentTab } from './tabs'

const holder = (...rights: AdminRight[]): RightsHolder => ({ role: 'member', isAdmin: false, rights })
const ids = (viewer: RightsHolder) => adminTabsFor(viewer).map((tab) => tab.id)

describe('adminTabsFor', () => {
  it('gives the owner and administrators every tab, in the fixed order', () => {
    const all = ['users', 'directions', 'rights', 'places', 'disabled', 'groups', 'journal']
    expect(ids({ role: 'owner', isAdmin: true })).toEqual(all)
    expect(ids({ role: 'member', isAdmin: true })).toEqual(all)
  })

  it('opens each tab only with the right it serves', () => {
    expect(ids(holder('grant_rights'))).toEqual(['users', 'rights', 'journal'])
    expect(ids(holder('manage_units'))).toEqual(['users', 'places'])
    expect(ids(holder('block'))).toEqual(['users', 'disabled'])
    expect(ids(holder('manage_groups'))).toEqual(['users', 'groups'])
  })

  it('combines tabs of several rights and ignores the rights that serve no tab', () => {
    expect(ids(holder('block', 'manage_groups', 'invite', 'set_hot'))).toEqual(['users', 'disabled', 'groups'])
    expect(ids(holder('invite', 'set_structure', 'edit_profile', 'see_all_tasks', 'see_pulse', 'set_hot', 'edit_tasks'))).toEqual([])
  })

  it('shows no tab to a plain employee', () => {
    expect(ids({ role: 'member', isAdmin: false })).toEqual([])
    expect(ids(holder())).toEqual([])
  })

  it('reserves direction settings for owners and administrators even when every individual right is delegated', () => {
    expect(ids(holder(...ADMIN_RIGHT_KEYS))).not.toContain('directions')
    expect(currentTab(adminTabsFor(holder(...ADMIN_RIGHT_KEYS)), 'directions')).toBe('users')
  })

  it('has a tab exactly when the section itself is shown', () => {
    // Every set of rights (2^11), against the rule that puts «Администрирование» in the menu.
    for (let mask = 0; mask < 1 << ADMIN_RIGHT_KEYS.length; mask += 1) {
      const viewer = holder(...ADMIN_RIGHT_KEYS.filter((_, i) => mask & (1 << i)))
      expect(adminTabsFor(viewer).length > 0).toBe(canSeeAdminSection(viewer))
    }
  })
})

describe('currentTab', () => {
  const tabs = adminTabsFor(holder('block', 'manage_groups'))

  it('keeps the tab asked for when the viewer has it', () => {
    expect(currentTab(tabs, 'groups')).toBe('groups')
  })

  it('opens the first available tab by default', () => {
    expect(currentTab(tabs, null)).toBe('users')
  })

  it('falls back to the first tab when the one asked for is not theirs (a right was taken away)', () => {
    expect(currentTab(tabs, 'journal')).toBe('users')
  })

  it('has no tab to open without any', () => {
    expect(currentTab([], 'groups')).toBeNull()
  })
})
