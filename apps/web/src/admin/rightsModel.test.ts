import { describe, expect, it } from 'vitest'
import { ADMIN_RIGHT_KEYS, SetPersonRightsInput, UnitRightsInput, type AdminRight, type PersonRightsDto, type RightsHolder } from '@task-manager/shared/model'
import {
  choiceOf,
  draftFrom,
  grantedLabels,
  grantedText,
  hasRightsChanges,
  personalCount,
  rightRows,
  rightsInput,
  unitChoiceLabel,
  unitRightRows,
  unitRightsDiff,
  unitRightsInput,
  wholeLock,
  type RightsDraft,
} from './rightsModel'

const OWNER = { id: 'owner', role: 'owner' as const, isAdmin: true }
const ADMIN = { id: 'admin', role: 'member' as const, isAdmin: true }
const holder = (id: string, ...rights: AdminRight[]) => ({ id, role: 'member' as const, isAdmin: false, rights })
const PERSON = { id: 'p', role: 'member' as const }

const dto = (over: Partial<PersonRightsDto> = {}): PersonRightsDto => ({ userId: 'p', isAdmin: false, personal: {}, fromUnit: [], effective: [], ...over })
const keyOf = (rows: ReturnType<typeof rightRows>, right: AdminRight) => rows.find((row) => row.info.key === right)!

describe('choiceOf', () => {
  it('reads the three positions of a right: own «да», own «нет», follow the department', () => {
    const personal = { invite: true, block: false }
    expect(choiceOf(personal, 'invite')).toBe('yes')
    expect(choiceOf(personal, 'block')).toBe('no')
    expect(choiceOf(personal, 'set_hot')).toBe('unit')
  })
})

describe('rightRows', () => {
  it('lists the eleven rights in the PM order with position, department value and the viewer’s lock', () => {
    const rows = rightRows(dto({ personal: { invite: true, set_hot: false }, fromUnit: ['set_hot', 'edit_profile'] }), ADMIN, PERSON)
    expect(rows.map((row) => row.info.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(keyOf(rows, 'invite')).toMatchObject({ saved: 'yes', fromUnit: false, locked: null })
    expect(keyOf(rows, 'set_hot')).toMatchObject({ saved: 'no', fromUnit: true, locked: null })
    expect(keyOf(rows, 'edit_profile')).toMatchObject({ saved: 'unit', fromUnit: true })
    expect(keyOf(rows, 'block')).toMatchObject({ saved: 'unit', fromUnit: false })
  })

  it('locks a right the viewer does not hold, and only that one', () => {
    const rows = rightRows(dto(), holder('h', 'grant_rights', 'invite', 'set_hot'), PERSON)
    expect(keyOf(rows, 'invite').locked).toBeNull()
    expect(keyOf(rows, 'set_hot').locked).toBeNull()
    expect(keyOf(rows, 'grant_rights').locked).toBeNull()
    expect(keyOf(rows, 'block').locked).toBe('not_held')
    expect(rows.filter((row) => row.locked === null)).toHaveLength(3)
  })

  it('locks every row for the person’s own rights, the owner and someone who holds more', () => {
    const rows = (viewer: RightsHolder & { id: string }, person: { id: string; role: 'owner' | 'member' }, over?: Partial<PersonRightsDto>) =>
      rightRows(dto({ effective: [...ADMIN_RIGHT_KEYS], ...over }), viewer, person)
    expect(rows(ADMIN, { id: 'admin', role: 'member' }).every((row) => row.locked === 'own')).toBe(true)
    expect(rows(ADMIN, { id: 'owner', role: 'owner' }).every((row) => row.locked === 'owner')).toBe(true)
    // Someone holding the right 10 and one more cannot touch a person who has everything.
    expect(rows(holder('h', 'grant_rights', 'invite'), PERSON).every((row) => row.locked === 'stronger')).toBe(true)
  })

  it('locks every row for someone without the right to hand out rights', () => {
    const rows = rightRows(dto(), holder('h', 'invite', 'set_hot'), PERSON)
    expect(rows.every((row) => row.locked === 'no_right')).toBe(true)
  })
})

describe('wholeLock', () => {
  it('is empty when some rights can be changed, even if a single one is out of reach', () => {
    expect(wholeLock(dto(), holder('h', 'grant_rights', 'invite'), PERSON)).toBeNull()
    expect(wholeLock(dto(), OWNER, PERSON)).toBeNull()
  })

  it('names why nothing can be changed: oneself, the owner, a stronger person', () => {
    expect(wholeLock(dto(), ADMIN, { id: 'admin', role: 'member' })).toBe('own')
    expect(wholeLock(dto(), ADMIN, { id: 'owner', role: 'owner' })).toBe('owner')
    expect(wholeLock(dto({ effective: ['block'] }), holder('h', 'grant_rights'), PERSON)).toBe('stronger')
    expect(wholeLock(dto({ isAdmin: true, effective: [...ADMIN_RIGHT_KEYS] }), holder('h', 'grant_rights'), PERSON)).toBe('stronger')
  })
})

describe('rightsInput: from the three positions back to a request', () => {
  const rows = rightRows(
    dto({ personal: { invite: true, block: false, set_hot: true }, fromUnit: ['edit_profile'] }),
    ADMIN,
    PERSON,
  )

  it('sends nothing while nothing was touched', () => {
    expect(rightsInput(rows, draftFrom(rows))).toEqual({ rights: {} })
    expect(hasRightsChanges(rows, draftFrom(rows))).toBe(false)
  })

  it('sends only the rights whose position changed: true, false, or null for «как у отдела»', () => {
    const draft: RightsDraft = {
      ...draftFrom(rows),
      invite: 'no', // yes -> no
      block: 'unit', // no -> follow the department
      set_structure: 'yes', // follow -> yes
      see_pulse: 'no', // follow -> no
    }
    const input = rightsInput(rows, draft)
    expect(input).toEqual({ rights: { invite: false, block: null, set_structure: true, see_pulse: false } })
    expect(hasRightsChanges(rows, draft)).toBe(true)
  })

  it('does not send a right that was changed and changed back', () => {
    const draft: RightsDraft = { ...draftFrom(rows), invite: 'no' }
    expect(rightsInput(rows, { ...draft, invite: 'yes' })).toEqual({ rights: {} })
  })

  it('never sends a locked row', () => {
    const limited = rightRows(dto({ personal: { block: true } }), holder('h', 'grant_rights', 'invite'), PERSON)
    const draft: RightsDraft = { ...draftFrom(limited), block: 'no', invite: 'yes' }
    expect(rightsInput(limited, draft)).toEqual({ rights: { invite: true } })
  })

  it('makes a body the server contract accepts', () => {
    const draft: RightsDraft = { ...draftFrom(rows), invite: 'unit', set_hot: 'no' }
    expect(SetPersonRightsInput.safeParse(rightsInput(rows, draft)).success).toBe(true)
    expect(SetPersonRightsInput.safeParse(rightsInput(rows, draftFrom(rows))).success).toBe(true)
  })
})

describe('unitChoiceLabel and personalCount', () => {
  it('says what following the department means now', () => {
    expect(unitChoiceLabel({ fromUnit: true })).toBe('Как у отдела (сейчас: да)')
    expect(unitChoiceLabel({ fromUnit: false })).toBe('Как у отдела (сейчас: нет)')
  })

  it('counts the personal settings, both «да» and «нет»', () => {
    expect(personalCount({})).toBe(0)
    expect(personalCount({ invite: true, block: false, set_hot: true })).toBe(3)
  })
})

describe('department rights', () => {
  it('shows eleven checkboxes with the department’s rights ticked', () => {
    const rows = unitRightRows(ADMIN, new Set<AdminRight>(['invite', 'edit_profile']))
    expect(rows).toHaveLength(11)
    expect(rows.filter((row) => row.checked).map((row) => row.info.number)).toEqual([1, 3])
    expect(rows.every((row) => row.locked === null)).toBe(true)
  })

  it('greys out the rights the viewer does not hold, in both directions', () => {
    const rows = unitRightRows(holder('h', 'grant_rights', 'invite'), new Set<AdminRight>(['block']))
    expect(rows.find((row) => row.info.key === 'invite')!.locked).toBeNull()
    expect(rows.find((row) => row.info.key === 'block')).toMatchObject({ checked: true, locked: 'not_held' })
    expect(rows.filter((row) => row.locked === null).map((row) => row.info.key)).toEqual(['invite', 'grant_rights'])
  })

  it('finds what changed between the department’s rights and the draft', () => {
    expect(unitRightsDiff(['invite', 'block'], new Set<AdminRight>(['invite', 'block']))).toEqual([])
    expect(unitRightsDiff(['invite', 'block'], new Set<AdminRight>(['block', 'see_pulse']))).toEqual(['invite', 'see_pulse'])
    expect(unitRightsDiff([], new Set<AdminRight>())).toEqual([])
  })

  it('sends the whole set, in the PM order', () => {
    const input = unitRightsInput(new Set<AdminRight>(['see_pulse', 'invite', 'grant_rights']))
    expect(input).toEqual({ rights: ['invite', 'see_pulse', 'grant_rights'] })
    expect(UnitRightsInput.safeParse(input).success).toBe(true)
    expect(unitRightsInput(new Set())).toEqual({ rights: [] })
  })

  it('names the granted rights by their names, in the PM order, without numbers', () => {
    expect(grantedText(['edit_profile', 'invite', 'set_structure'])).toBe('Права: Приглашать сотрудников; Менять руководителя, отдел и офис; Менять имя и роль')
    expect(grantedLabels(['see_all_tasks', 'invite'])).toBe('Приглашать сотрудников; Видеть все задачи')
    expect(grantedLabels(undefined)).toBe('')
    expect(grantedText([])).toBe('Права не выдаёт')
    expect(grantedText(undefined)).toBe('Права не выдаёт')
  })
})
