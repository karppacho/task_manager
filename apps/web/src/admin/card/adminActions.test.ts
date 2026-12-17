import { describe, expect, it } from 'vitest'
import type { AdminRight, UserDto } from '@task-manager/shared/model'
import { PASSWORD_NOTE, RESET_WARNING, adminActionsFor } from './actions'

// The block on the employee card: who gets «Сделать администратором», «Сбросить вход» / «Новая ссылка-приглашение», «Отключить»
// and, for a disabled person, «Вернуть».

const person = (id: string, extra: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName: id,
  lastName: '',
  role: 'member',
  managerId: 'owner',
  jobTitle: '',
  positionId: null,
  unitId: null,
  officeId: null,
  phone: null,
  email: null,
  lastLoginAt: '2026-10-01T09:00:00.000Z',
  isAdmin: false,
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...extra,
})
const holder = (id: string, ...rights: AdminRight[]) => person(id, { rights })

const OWNER = person('owner', { role: 'owner', managerId: null, isAdmin: true })
const ADMIN = person('admin', { isAdmin: true })
// Signed into already, and one who has not yet: the link and the reset are different actions.
const TARGET = person('target')
const FRESH = person('fresh', { lastLoginAt: null })
const NONE = { setAdmin: false, access: null, password: false, disable: false, unblock: false }

describe('adminActionsFor', () => {
  it('lets the owner change administrators and gives both owner and administrators the colleague’s account actions', () => {
    expect(adminActionsFor(OWNER, TARGET)).toEqual({ setAdmin: true, access: 'reset', password: false, disable: true, unblock: false })
    expect(adminActionsFor(ADMIN, TARGET)).toEqual({ setAdmin: false, access: 'reset', password: false, disable: true, unblock: false })
  })

  it('offers «Сбросить вход» to one who signed in, and the new link to one who has not yet', () => {
    expect(adminActionsFor(ADMIN, TARGET).access).toBe('reset')
    expect(adminActionsFor(ADMIN, FRESH).access).toBe('invite')
    expect(adminActionsFor(OWNER, FRESH).access).toBe('invite')
  })

  it('gives a holder of one right only its action', () => {
    expect(adminActionsFor(holder('h4', 'block'), TARGET)).toEqual({ setAdmin: false, access: null, password: false, disable: true, unblock: false })
    // Right 1 gives the link back to one who has not signed in — and nothing more.
    expect(adminActionsFor(holder('h1', 'invite'), FRESH)).toEqual({ setAdmin: false, access: 'invite', password: false, disable: false, unblock: false })
  })

  it('takes the account of one who signed in from everyone but an administrator or the owner', () => {
    // Right 10 alone, or with 1 and 4: not enough to reset a working account.
    expect(adminActionsFor(holder('h10', 'grant_rights'), TARGET).access).toBeNull()
    expect(adminActionsFor(holder('h', 'grant_rights', 'invite', 'block'), TARGET).access).toBeNull()
    expect(adminActionsFor(holder('h1', 'invite'), TARGET).access).toBeNull()
  })

  it('gives «Администратор» only to the owner, not to an administrator or a holder of right 10', () => {
    expect(adminActionsFor(holder('h10', 'grant_rights'), TARGET).setAdmin).toBe(false)
    expect(adminActionsFor(holder('h', 'grant_rights', 'invite', 'block'), FRESH).setAdmin).toBe(false)
    expect(adminActionsFor(ADMIN, TARGET).setAdmin).toBe(false)
    expect(adminActionsFor(OWNER, TARGET).setAdmin).toBe(true)
  })

  it('offers only the owner to take the administrator off another administrator', () => {
    expect(adminActionsFor(ADMIN, person('admin2', { isAdmin: true }))).toEqual({ setAdmin: false, access: 'reset', password: false, disable: true, unblock: false })
    expect(adminActionsFor(OWNER, person('admin2', { isAdmin: true })).setAdmin).toBe(true)
  })

  it('gives nothing to those without these rights', () => {
    expect(adminActionsFor(person('plain'), TARGET)).toEqual(NONE)
    expect(adminActionsFor(holder('h', 'invite', 'set_structure', 'edit_profile', 'see_all_tasks'), TARGET)).toEqual({ ...NONE })
    expect(adminActionsFor(holder('h', 'set_structure', 'edit_profile', 'manage_units', 'manage_groups'), FRESH)).toEqual(NONE)
  })

  it('lets an administrator manage the owner’s account but preserves the owner role and forbids self-actions', () => {
    expect(adminActionsFor(ADMIN, OWNER)).toEqual({ setAdmin: false, access: 'reset', password: false, disable: true, unblock: false })
    expect(adminActionsFor(OWNER, OWNER)).toEqual(NONE)
    expect(adminActionsFor(holder('h', 'block', 'invite', 'grant_rights'), OWNER)).toEqual(NONE)
  })

  it('does not act on oneself', () => {
    expect(adminActionsFor(ADMIN, ADMIN)).toEqual(NONE)
    const h = holder('h', 'block', 'invite')
    expect(adminActionsFor(h, h)).toEqual(NONE)
  })

  it('does not reach an administrator without being one, or a person who holds more', () => {
    const admin = person('admin2', { isAdmin: true })
    expect(adminActionsFor(holder('h', 'block', 'invite', 'grant_rights'), admin)).toEqual(NONE)
    expect(adminActionsFor(holder('h4', 'block'), admin).disable).toBe(false)
    // Not signed in yet: an administrator waiting to be activated cannot be intercepted by right 1.
    expect(adminActionsFor(holder('h1', 'invite'), person('admin3', { isAdmin: true, lastLoginAt: null })).access).toBeNull()
  })
})

describe('adminActionsFor: «Новый пароль»', () => {
  // The card tells whether the account has a password and a code from the app (EmployeeCardDto.signInSet). The last sign-in is not that:
  // «Сбросить вход» keeps it while taking both away.
  it('is for an administrator or the owner, and only for an account that has a password and a code from the app', () => {
    for (const viewer of [OWNER, ADMIN]) {
      expect(adminActionsFor(viewer, TARGET, true).password).toBe(true)
      expect(adminActionsFor(viewer, TARGET, false).password).toBe(false)
      // Not told: not offered by guess.
      expect(adminActionsFor(viewer, TARGET).password).toBe(false)
    }
    // Signed in once, reset since: the date stays, the password and the code are gone, so is the button.
    expect(adminActionsFor(ADMIN, person('reset', { lastLoginAt: '2026-10-01T09:00:00.000Z' }), false)).toMatchObject({ access: 'reset', password: false })
  })

  it('sits beside «Сбросить вход», not in its place', () => {
    expect(adminActionsFor(ADMIN, TARGET, true)).toEqual({ setAdmin: false, access: 'reset', password: true, disable: true, unblock: false })
    expect(adminActionsFor(OWNER, person('admin2', { isAdmin: true }), true)).toEqual({ setAdmin: true, access: 'reset', password: true, disable: true, unblock: false })
  })

  it('is not for the holders of rights without the switch — right 10, right 1, right 4, all of them together', () => {
    const everything = holder('h', 'invite', 'set_structure', 'edit_profile', 'block', 'see_all_tasks', 'manage_units', 'see_pulse', 'manage_groups', 'set_hot', 'grant_rights', 'edit_tasks')
    for (const viewer of [holder('h10', 'grant_rights'), holder('h1', 'invite'), holder('h4', 'block'), holder('h', 'grant_rights', 'invite', 'block'), everything]) {
      expect(adminActionsFor(viewer, TARGET, true).password, viewer.id).toBe(false)
    }
    expect(adminActionsFor(person('plain'), TARGET, true)).toEqual(NONE)
  })

  it('allows an administrator to help the owner, but is not for oneself or for a disabled person', () => {
    expect(adminActionsFor(ADMIN, ADMIN, true).password).toBe(false)
    expect(adminActionsFor(OWNER, OWNER, true).password).toBe(false)
    expect(adminActionsFor(ADMIN, OWNER, true).password).toBe(true)
    expect(adminActionsFor(OWNER, person('off', { disabled: true }), true).password).toBe(false)
  })
})

describe('adminActionsFor: a disabled person', () => {
  const OFF = person('off', { disabled: true })

  it('offers only «Вернуть», to the owner, administrators and holders of right 4', () => {
    const back = { setAdmin: false, access: null, password: false, disable: false, unblock: true }
    expect(adminActionsFor(OWNER, OFF)).toEqual(back)
    expect(adminActionsFor(ADMIN, OFF)).toEqual(back)
    expect(adminActionsFor(holder('h4', 'block'), OFF)).toEqual(back)
  })

  it('offers nothing without right 4', () => {
    expect(adminActionsFor(holder('h', 'invite', 'grant_rights'), OFF)).toEqual(NONE)
    expect(adminActionsFor(person('plain'), OFF)).toEqual(NONE)
  })

  it('does not return a disabled administrator to a holder of right 4', () => {
    const off = person('off-admin', { disabled: true, isAdmin: true })
    expect(adminActionsFor(holder('h4', 'block'), off)).toEqual(NONE)
    expect(adminActionsFor(ADMIN, off).unblock).toBe(true)
  })
})

describe('PASSWORD_NOTE', () => {
  it('says what stays and when «Сбросить вход» is the one to press', () => {
    for (const word of ['войти заново', 'Код из приложения', 'Telegram', 'нейросети', 'Сбросить вход']) expect(PASSWORD_NOTE).toContain(word)
  })
})

describe('RESET_WARNING', () => {
  it('says what stops working when the sign-in is reset: the password, the code, Telegram and the AI assistants', () => {
    for (const word of ['пароль', 'код', 'Telegram', 'нейросети']) expect(RESET_WARNING).toContain(word)
  })
})
