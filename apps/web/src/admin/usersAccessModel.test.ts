import { describe, expect, it } from 'vitest'
import { company, ownerId, annaId, pavelId, irinaId, person } from './ownershipTestSupport'
import { accessLevelLabel, accessOptions, accessRefusal, accessStatus, accessStatusLabel, mayCreateInvite, type AccessData } from './usersAccessModel'

function data(): AccessData {
  const users = company(); users[1]!.isAdmin = true
  return { viewer: users[0]!, rows: users.map(user => ({ user, signInSet: true })), invites: [] }
}
describe('users and access presentation and public policy', () => {
  it('separates a job title from the access level and keeps sign-in state separate from the last login', () => {
    const user = person(pavelId, { jobTitle: 'Собственник', lastLoginAt: '2026-11-10T10:00:00Z' })
    expect(accessLevelLabel(user)).toBe('Сотрудник')
    expect(accessStatus({ user, signInSet: false })).toBe('pending')
    expect(accessStatusLabel({ user, signInSet: false })).toBe('Вход не настроен')
    expect(accessStatusLabel({ user: { ...user, lastLoginAt: null }, signInSet: false })).toBe('Не входил')
    expect(accessStatusLabel({ user: { ...user, disabled: true }, signInSet: true })).toBe('Отключён')
  })
  it('offers administrator and ownership changes only to the owner, never against oneself', () => {
    const context = data(), target = context.rows[2]!
    expect(accessOptions(context, target).map(option => option.action)).toEqual(expect.arrayContaining(['grant', 'ownership']))
    expect(accessOptions(context, context.rows[0]!)).toEqual([])
    context.viewer = context.rows[1]!.user
    expect(accessOptions(context, target).some(option => ['grant', 'ownership'].includes(option.action))).toBe(false)
  })
  it('allows a real administrator to manage another administrator and the owner', () => {
    const context = data(); context.viewer = context.rows[1]!.user
    for (const action of ['sessions', 'password', 'reset'] as const) {
      expect(accessRefusal(context, { action, userId: ownerId })).toBeNull()
    }
    context.viewer = { ...context.viewer, id: irinaId }
    expect(accessRefusal(context, { action: 'sessions', userId: annaId })).toBeNull()
  })
  it('does not infer unused sign-in from lastLoginAt=null when credentials are already set', () => {
    const context = data(); context.viewer = { ...context.rows[1]!.user, isAdmin: false, rights: ['block', 'invite'] }
    expect(context.rows[2]!.user.lastLoginAt).toBeNull()
    expect(accessRefusal(context, { action: 'reinvite', userId: pavelId })).not.toBeNull()
    expect(accessOptions(context, context.rows[2]!).map(option => option.action)).toEqual(['disable'])
  })
  it('keeps delegated blocking/invitation distinct from administrator-only actions and stronger targets', () => {
    const context = data(); context.viewer = { ...context.rows[1]!.user, isAdmin: false, rights: ['block', 'invite'] }
    context.rows[2]!.signInSet = false
    expect(accessOptions(context, context.rows[2]!).map(option => option.action)).toEqual(['reinvite', 'disable'])
    expect(accessOptions(context, context.rows[0]!)).toEqual([])
  })
  it('permits new-account creation for a manager with active reports even without invite, but not without either basis', () => {
    const context = data(); context.viewer = { ...context.rows[1]!.user, isAdmin: false, rights: ['block'] }
    expect(mayCreateInvite(context)).toBe(true)
    expect(accessRefusal(context, { action: 'invite' })).toBeNull()
    context.rows[2]!.user.disabled = true
    expect(mayCreateInvite(context)).toBe(false)
    expect(accessRefusal(context, { action: 'invite' })).not.toBeNull()
    context.viewer.rights = ['block', 'invite']
    expect(mayCreateInvite(context)).toBe(true)
  })
  it('shows concrete structural blocking and returning constraints without inventing a new permission', () => {
    const context = data(); context.rows[1]!.user.headedUnitIds = ['service']
    const options = accessOptions(context, context.rows[1]!)
    expect(options.find(option => option.action === 'disable')?.disabled).toContain('главу отдела')
    context.rows[1]!.user.headedUnitIds = []
    expect(accessOptions(context, context.rows[1]!).find(option => option.action === 'disable')?.disabled).toContain('Активных подчинённых: 1')
    context.rows[1]!.user.disabled = true; context.rows[2]!.user.disabled = true
    expect(accessOptions(context, context.rows[2]!).find(option => option.action === 'unblock')?.disabled).toContain('Руководитель сотрудника отключён')
    expect(accessOptions(context, context.rows[2]!).map(option => option.action)).toEqual(['unblock'])
  })
  it('binds revocation to an exact pending invitation and preserves reset protection for used accounts', () => {
    const context = data(), row = context.rows[2]!
    row.signInSet = false; row.user.lastLoginAt = '2026-11-10T10:00:00Z'
    const invite = { id: 'invite1', userId: pavelId, login: row.user.login, firstName: row.user.firstName, lastName: row.user.lastName, createdAt: '2026-11-12T10:00:00Z', expiresAt: '2026-11-19T10:00:00Z', createdBy: ownerId, linkDelivery: 'manual' as const }
    context.invites = [invite]
    expect(accessOptions(context, row, invite).map(option => option.action)).toEqual(['reset', 'revoke'])
    expect(accessRefusal(context, { action: 'revoke', userId: pavelId, inviteId: 'another-invite' })).not.toBeNull()
    context.viewer = { ...context.rows[1]!.user, isAdmin: false, rights: ['block', 'invite'] }
    expect(accessOptions(context, row, invite)).toEqual([])
  })
})
