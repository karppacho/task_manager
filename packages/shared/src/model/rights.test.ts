import { describe, expect, it } from 'vitest'
import { PlaceName } from './admin'
import { canEditPlacement, canEditProfile, canMoveUnder, canSeeBirthDate, canSeePulse, managerCandidates } from './org-tree'
import { allowedActions, canSee } from './policy'
import {
  ADMIN_RIGHT_KEYS,
  ADMIN_RIGHTS,
  accountActionMessage,
  canSeeAdminSection,
  canSeeJournal,
  checkAccountAction,
  checkRightsChange,
  checkUnitRightsChange,
  effectiveRights,
  hasRight,
  outranks,
  parseRightsMap,
  rightsOf,
  type AdminRight,
} from './rights'
import { COMPANY, COMPANY_ORG, FLAT_ORG, makeTask, owner, stranger } from './testing'
import type { Actor } from './types'

const holder = (id: string, ...rights: AdminRight[]): Actor => ({ id, role: 'member', isAdmin: false, rights })
const admin: Actor = { id: 'ADM', role: 'member', isAdmin: true }

describe('the eleven rights', () => {
  it('are numbered 1–11 in the PM order, each with a label', () => {
    expect(ADMIN_RIGHTS.map((right) => right.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(ADMIN_RIGHTS.map((right) => right.key)).toEqual([...ADMIN_RIGHT_KEYS])
    for (const right of ADMIN_RIGHTS) expect(right.label.length).toBeGreaterThan(0)
  })

  it('name other rights in their hints by name, never by number (decision 30.10)', () => {
    for (const right of ADMIN_RIGHTS) expect(right.hint, right.key).not.toMatch(/прав[оа] \d/)
  })

  it('reads stored settings leniently: unknown keys and non-booleans are no rights', () => {
    expect(parseRightsMap({ invite: true, block: false, fly: true, see_pulse: 'yes' })).toEqual({ invite: true, block: false })
    expect(parseRightsMap(null)).toEqual({})
    expect(parseRightsMap(['invite'])).toEqual({})
  })

  it('come from the person first, then from the department; the owner and an administrator hold all', () => {
    const all = [...ADMIN_RIGHT_KEYS]
    expect(effectiveRights({ role: 'owner', isAdmin: true, personal: {}, unit: {} })).toEqual(all)
    expect(effectiveRights({ role: 'member', isAdmin: true, personal: {}, unit: {} })).toEqual(all)
    expect(effectiveRights({ role: 'member', isAdmin: false, personal: {}, unit: { invite: true, block: true } })).toEqual(['invite', 'block'])
    // «Нет» in the card beats «да» of the department; «да» in the card needs no department.
    expect(effectiveRights({ role: 'member', isAdmin: false, personal: { block: false, see_pulse: true }, unit: { invite: true, block: true } })).toEqual([
      'invite',
      'see_pulse',
    ])
    expect(effectiveRights({ role: 'member', isAdmin: false, personal: {}, unit: {} })).toEqual([])
  })

  it('are held by the owner and administrators without a list; a list counts for everyone else', () => {
    expect(hasRight(owner, 'grant_rights')).toBe(true)
    expect(hasRight(admin, 'edit_tasks')).toBe(true)
    expect(hasRight(stranger, 'invite')).toBe(false)
    expect(hasRight(holder('H', 'invite'), 'invite')).toBe(true)
    expect(rightsOf(holder('H', 'block', 'invite'))).toEqual(['invite', 'block'])
  })

  it('open «Администрирование» for rights 4, 6, 8 or 10 and the journal for right 10', () => {
    expect(canSeeAdminSection(holder('H', 'invite', 'edit_profile', 'see_all_tasks'))).toBe(false)
    for (const right of ['block', 'manage_units', 'manage_groups', 'grant_rights'] as const) {
      expect(canSeeAdminSection(holder('H', right)), right).toBe(true)
    }
    expect(canSeeJournal(holder('H', 'block'))).toBe(false)
    expect(canSeeJournal(holder('H', 'grant_rights'))).toBe(true)
    expect(canSeeJournal(owner)).toBe(true)
  })
})

describe('handing out rights (decision 2)', () => {
  const target = (id: string, ...rights: AdminRight[]) => ({ ...holder(id, ...rights) })

  it('needs right 10 and never touches one’s own rights or the owner’s', () => {
    expect(checkRightsChange(holder('H', 'invite'), target('T'), { rights: ['invite'] })).toBe('no_right')
    const granter = holder('H', 'grant_rights', 'invite')
    expect(checkRightsChange(granter, target('H', 'grant_rights'), { rights: ['invite'] })).toBe('own')
    expect(checkRightsChange(granter, { id: 'O', role: 'owner', isAdmin: true }, { rights: ['invite'] })).toBe('owner')
  })

  it('gives and takes only rights the granter holds, and leaves alone someone with a right the granter lacks', () => {
    const granter = holder('H', 'grant_rights', 'invite')
    expect(checkRightsChange(granter, target('T'), { rights: ['invite'] })).toBeNull()
    expect(checkRightsChange(granter, target('T'), { rights: ['block'] })).toBe('not_held')
    expect(checkRightsChange(granter, target('T', 'block'), { rights: ['invite'] })).toBe('stronger')
    expect(checkRightsChange(granter, { id: 'A', role: 'member', isAdmin: true }, { admin: false })).toBe('stronger')
  })

  it('lets only the actual owner switch «Администратор», not an administrator or all eleven rights', () => {
    const everything = holder('H', ...ADMIN_RIGHT_KEYS)
    expect(checkRightsChange(everything, target('T'), { admin: true })).toBe('admin_only')
    expect(checkRightsChange(admin, target('T'), { admin: true })).toBe('admin_only')
    expect(checkRightsChange(admin, { id: 'A', role: 'member', isAdmin: true }, { admin: false })).toBe('admin_only')
    expect(checkRightsChange(owner, target('T'), { admin: true })).toBeNull()
    expect(checkRightsChange(owner, { id: 'A', role: 'member', isAdmin: true }, { admin: false })).toBeNull()
    expect(checkRightsChange(admin, target('T'), { admin: false })).toBeNull()
  })

  it('treats a department like a person: right 10 and only rights the granter holds', () => {
    expect(checkUnitRightsChange(holder('H', 'invite'), ['invite'])).toBe('no_right')
    expect(checkUnitRightsChange(holder('H', 'grant_rights', 'invite'), ['invite'])).toBeNull()
    expect(checkUnitRightsChange(holder('H', 'grant_rights'), ['invite'])).toBe('not_held')
  })
})

describe('who outranks whom', () => {
  const adminTarget: Actor = { id: 'A', role: 'member', isAdmin: true }

  it('is a right the actor lacks, or the administrator switch the actor does not have', () => {
    expect(outranks(holder('T', 'invite'), holder('H', 'invite', 'block'))).toBe(false)
    expect(outranks(holder('T', 'see_all_tasks'), holder('H', 'invite'))).toBe(true)
    // Every checkbox is still not the switch.
    expect(outranks(adminTarget, holder('H', ...ADMIN_RIGHT_KEYS))).toBe(true)
    expect(outranks(adminTarget, admin)).toBe(false)
    expect(outranks(adminTarget, owner)).toBe(false)
  })
})

describe('blocking, returning and «Сбросить вход» (security review 30.10)', () => {
  const blocker = holder('H', 'block')
  const inviter = holder('H', 'invite')
  const pendingAdmin = { id: 'A', role: 'member' as const, isAdmin: true, inUse: false }

  it('blocks and returns with right 4, never oneself, the owner or someone stronger', () => {
    expect(checkAccountAction(blocker, holder('T'), 'block')).toBeNull()
    expect(checkAccountAction(blocker, holder('T'), 'unblock')).toBeNull()
    expect(checkAccountAction(holder('H'), holder('T'), 'block')).toBe('no_right')
    expect(checkAccountAction(blocker, holder('H', 'block'), 'block')).toBe('own')
    expect(checkAccountAction(blocker, { id: 'O', role: 'owner', isAdmin: true }, 'block')).toBe('owner')
    expect(checkAccountAction(blocker, holder('T', 'see_all_tasks'), 'block')).toBe('stronger')
    expect(checkAccountAction(blocker, { id: 'A', role: 'member', isAdmin: true }, 'unblock')).toBe('stronger')
    expect(checkAccountAction(admin, { id: 'A', role: 'member', isAdmin: true }, 'block')).toBeNull()
  })

  it('sends the invitation again with right 1 only to someone not stronger — a pending administrator is not taken over', () => {
    expect(checkAccountAction(inviter, { ...holder('T'), inUse: false }, 'reissue')).toBeNull()
    expect(checkAccountAction(inviter, pendingAdmin, 'reissue')).toBe('stronger')
    expect(checkAccountAction(inviter, { ...holder('T', 'see_all_tasks'), inUse: false }, 'reissue')).toBe('stronger')
    expect(checkAccountAction(blocker, { ...holder('T'), inUse: false }, 'reissue')).toBe('no_right')
    expect(checkAccountAction(admin, pendingAdmin, 'reissue')).toBeNull()
  })

  it('resets an account that was signed into only as an administrator or the owner, never one’s own', () => {
    const granter = holder('H', ...ADMIN_RIGHT_KEYS)
    expect(checkAccountAction(granter, { ...holder('T'), inUse: true }, 'reissue')).toBe('admin_only')
    expect(checkAccountAction(admin, { ...holder('T'), inUse: true }, 'reissue')).toBeNull()
    expect(checkAccountAction(admin, { id: 'ADM', role: 'member', isAdmin: true, inUse: true }, 'reissue')).toBe('own')
    expect(checkAccountAction(owner, { id: 'owner', role: 'owner', isAdmin: true, inUse: true }, 'reissue')).toBe('own')
    expect(accountActionMessage('reissue', 'admin_only')).toContain('только администратор')
  })

  it('gives the link of «Новый пароль» only to an administrator or the owner — whatever rights the rest hold — and never for oneself', () => {
    const everything = holder('H', ...ADMIN_RIGHT_KEYS)
    const target = { ...holder('T'), inUse: true }
    expect(checkAccountAction(admin, target, 'password')).toBeNull()
    expect(checkAccountAction(owner, target, 'password')).toBeNull()
    // Not right 10, not right 1, not every checkbox without the switch.
    for (const rights of [['grant_rights'], ['invite'], ['block'], [...ADMIN_RIGHT_KEYS]] as const) {
      expect(checkAccountAction(holder('H', ...rights), target, 'password'), rights.join()).toBe('admin_only')
    }
    expect(checkAccountAction(everything, target, 'password')).toBe('admin_only')
    // The same rule whether or not the account was signed into: the 409 for an unfinished registration comes after the rights.
    expect(checkAccountAction(holder('H', 'invite'), { ...holder('T'), inUse: false }, 'password')).toBe('admin_only')
    expect(checkAccountAction(admin, { ...holder('T'), inUse: false }, 'password')).toBeNull()
    expect(checkAccountAction(admin, { id: 'ADM', role: 'member', isAdmin: true, inUse: true }, 'password')).toBe('own')
    expect(checkAccountAction(admin, { id: 'owner', role: 'owner', isAdmin: true, inUse: true }, 'password')).toBeNull()
    expect(checkAccountAction(owner, { id: 'owner', role: 'owner', isAdmin: true, inUse: true }, 'password')).toBe('own')
  })

  it('allows a real administrator every existing account action on another owner or admin, preserving self and granular limits', () => {
    for (const action of ['block', 'unblock', 'reissue', 'password', 'sessions'] as const) {
      for (const role of ['owner', 'member'] as const) {
        const target = { id: 'OTHER', role, isAdmin: true, inUse: true }
        expect(checkAccountAction(admin, target, action), `${role}: ${action}`).toBeNull()
        expect(checkAccountAction({ ...admin, id: target.id }, target, action), `${role}: self ${action}`).toBe('own')
        expect(checkAccountAction(holder('H', ...ADMIN_RIGHT_KEYS), target, action), `${role}: granular ${action}`).not.toBeNull()
      }
    }
  })

  it('says why a link for a new password is refused, in its own words and not those of the reset', () => {
    for (const refusal of ['own', 'owner', 'admin_only', 'stronger', 'no_right'] as const) {
      const text = accountActionMessage('password', refusal)
      expect(text, refusal).toContain('парол')
      expect(text, refusal).not.toBe(accountActionMessage('reissue', refusal))
    }
    expect(accountActionMessage('password', 'admin_only')).toContain('только администратор')
    expect(accountActionMessage('password', 'owner')).toContain('только администратор')
  })
})

describe('moving people by right 2 (security review 30.10)', () => {
  it('never brings a person from outside the branch into it, unless an administrator or the owner does', () => {
    const clerk = holder('E3', 'set_structure')
    expect(canMoveUnder(COMPANY_ORG, clerk, 'E1', 'D2')).toBe(true)
    expect(canMoveUnder(COMPANY_ORG, clerk, 'E1', 'E3')).toBe(false)
    expect(canMoveUnder(COMPANY_ORG, holder('M2', 'set_structure'), 'E1', 'E3')).toBe(false)
    expect(canMoveUnder(COMPANY_ORG, holder('M2', 'set_structure'), 'E3', 'D1')).toBe(true)
    expect(canMoveUnder(COMPANY_ORG, { ...admin }, 'E1', 'ADM')).toBe(true)
    expect(canMoveUnder(COMPANY_ORG, { ...owner, id: 'O' }, 'E1', 'O')).toBe(true)
  })

  it('leaves a manager their own branch and nothing outside it', () => {
    expect(canMoveUnder(COMPANY_ORG, holder('M2'), 'E3', 'ADM')).toBe(true)
    expect(canMoveUnder(COMPANY_ORG, holder('M2'), 'E3', 'D1')).toBe(false)
    expect(canMoveUnder(COMPANY_ORG, holder('M2'), 'E1', 'M2')).toBe(false)
  })
})

describe('names of departments and offices', () => {
  it('are trimmed, not blank, without control characters and not made of invisible ones alone', () => {
    expect(PlaceName.parse('  Офис 1 ')).toBe('Офис 1')
    expect(PlaceName.safeParse('Офис\u0000').success).toBe(false)
    expect(PlaceName.safeParse('​').success).toBe(false)
    expect(PlaceName.safeParse('​⁠ ').success).toBe(false)
    expect(PlaceName.safeParse('a'.repeat(81)).success).toBe(false)
  })
})

describe('what each right opens in the task rules', () => {
  const foreign = makeTask({ authorId: 'author', responsibleId: 'resp', coexecutorIds: [] })
  const ctx = { org: FLAT_ORG }

  it('right 5 sees every task; without it a stranger sees nothing', () => {
    expect(canSee(stranger, foreign, ctx)).toBe(false)
    expect(canSee({ ...stranger, rights: ['see_all_tasks'] }, foreign, ctx)).toBe(true)
  })

  it('right 11 edits and reminds on a visible task without submitting for its responsible', () => {
    const editor = allowedActions({ ...stranger, rights: ['see_all_tasks', 'edit_tasks'] }, foreign, ctx)
    expect(editor).toMatchObject({ edit: true, changeDue: true, cancel: true, setHot: true, setPriority: true, ping: true, complete: false })
    const plain = allowedActions({ ...stranger, rights: ['see_all_tasks'] }, foreign, ctx)
    expect(plain).toMatchObject({ edit: false, changeDue: false, cancel: false, setHot: false, ping: false, complete: false })
  })

  it('right 9 sets «Горит» on a visible task and may take it off, nothing else', () => {
    const hotter = { ...stranger, rights: ['see_all_tasks', 'set_hot'] as AdminRight[] }
    expect(allowedActions(hotter, foreign, ctx)).toMatchObject({ setHot: true, setPriority: false, edit: false, changeDue: false })
    expect(allowedActions(hotter, { ...foreign, priority: 'hot' }, ctx)).toMatchObject({ setPriority: true, edit: false })
  })
})

describe('what each right opens on the people screens', () => {
  it('right 3 edits the profile and sees the birthday, right 2 the placement; a manager both, inside their branch', () => {
    const profile = holder('E3', 'edit_profile')
    expect(canEditProfile(COMPANY_ORG, profile, 'D1')).toBe(true)
    expect(canEditPlacement(COMPANY_ORG, profile, 'D1')).toBe(false)
    expect(canSeeBirthDate(COMPANY_ORG, profile, 'D1')).toBe(true)
    const placement = holder('E3', 'set_structure')
    expect(canEditPlacement(COMPANY_ORG, placement, 'D1')).toBe(true)
    expect(canEditProfile(COMPANY_ORG, placement, 'D1')).toBe(false)
    expect(canEditProfile(COMPANY_ORG, holder('D1'), 'E1')).toBe(true)
    expect(canEditPlacement(COMPANY_ORG, holder('D1'), 'E1')).toBe(true)
    // Nobody edits their own card but the owner, whatever the rights; and the owner's card is the owner's alone.
    expect(canEditProfile(COMPANY_ORG, holder('E3', 'edit_profile'), 'E3')).toBe(false)
    expect(canEditProfile(COMPANY_ORG, holder('E3', 'edit_profile'), 'O')).toBe(false)
    expect(canEditPlacement(COMPANY_ORG, { ...admin }, 'O')).toBe(false)
    expect(canEditProfile(COMPANY_ORG, owner, 'O')).toBe(false)
    expect(canEditProfile(COMPANY_ORG, { ...owner, id: 'O' }, 'O')).toBe(true)
  })

  it('right 2 picks any manager; a manager only from their branch', () => {
    const people = COMPANY.map((person) => ({ ...person, firstName: person.id, lastName: person.id, jobTitle: '' }))
    const anywhere = managerCandidates(people, holder('E3', 'set_structure'), 'E1').map((person) => person.id)
    expect(anywhere).toContain('D2')
    // Not under the holder: a person from another branch is not pulled into one's own (security review 30.10).
    expect(anywhere).not.toContain('E3')
    expect(managerCandidates(people, holder('D1'), 'E1').map((person) => person.id)).not.toContain('D2')
  })

  it('right 7 sees anyone’s pulse; a colleague of the same level does not', () => {
    expect(canSeePulse(COMPANY_ORG, holder('E3'), 'E1')).toBe(false)
    expect(canSeePulse(COMPANY_ORG, holder('E3', 'see_pulse'), 'E1')).toBe(true)
  })
})
