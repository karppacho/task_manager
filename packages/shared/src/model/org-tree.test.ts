import { describe, expect, it } from 'vitest'
import { buildOrg } from './org'
import {
  branchIds,
  buildTreeRows,
  canEditCard,
  canSeeBirthDate,
  canSeePulse,
  countPeople,
  managerCandidates,
  personName,
  searchPeople,
  searchTree,
  type TreePerson,
} from './org-tree'
import { COMPANY } from './testing'

// The test company of testing.ts with names and job titles.
const TITLES: Record<string, string> = {
  O: 'Собственник',
  D1: 'Директор по продажам',
  D2: 'Директор по сервису',
  Z: 'Ассистент',
  M1: 'Руководитель дизайна',
  L2: 'Помощник директора',
  E1: 'Менеджер дизайна',
  E2: 'Менеджер дизайна',
  X: 'Бывший менеджер',
  M2: 'Старший инженер',
  E3: 'Инженер',
  ADM: 'Администратор системы',
}
const PEOPLE: TreePerson[] = COMPANY.map((person) => ({
  ...person,
  firstName: person.id,
  lastName: 'Тестов',
  jobTitle: TITLES[person.id]!,
}))
const ids = (rows: { id: string }[]) => rows.map((row) => row.id)

describe('buildTreeRows', () => {
  it('lists the company depth first from the owner, active before disabled, then by name', () => {
    const rows = buildTreeRows(PEOPLE, { showDisabled: true })
    expect(ids(rows)).toEqual(['O', 'D1', 'L2', 'M1', 'E1', 'E2', 'X', 'D2', 'M2', 'ADM', 'E3', 'Z'])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 2, 3, 3, 3, 1, 2, 3, 3, 1])
  })

  it('puts a person without a manager directly under the owner', () => {
    const z = buildTreeRows(PEOPLE).find((row) => row.id === 'Z')
    expect(z?.depth).toBe(1)
  })

  it('hides disabled people by default and does not count them as reports', () => {
    const rows = buildTreeRows(PEOPLE)
    expect(ids(rows)).not.toContain('X')
    expect(rows.find((row) => row.id === 'M1')?.reportCount).toBe(2)
    const all = buildTreeRows(PEOPLE, { showDisabled: true })
    expect(all.find((row) => row.id === 'M1')?.reportCount).toBe(3)
  })

  it('counts direct reports only', () => {
    const rows = buildTreeRows(PEOPLE)
    expect(Object.fromEntries(rows.map((row) => [row.id, row.reportCount]))).toMatchObject({ O: 3, D1: 2, D2: 1, M1: 2, M2: 2, E1: 0, Z: 0 })
  })

  it('folds a branch and keeps the count', () => {
    const rows = buildTreeRows(PEOPLE, { collapsed: new Set(['D1']) })
    expect(ids(rows)).toEqual(['O', 'D1', 'D2', 'M2', 'ADM', 'E3', 'Z'])
    expect(rows.find((row) => row.id === 'D1')).toMatchObject({ reportCount: 2, expanded: false })
    expect(rows.find((row) => row.id === 'D2')?.expanded).toBe(true)
  })

  it('moves active people up when their disabled manager is hidden', () => {
    const people = PEOPLE.map((person) => (person.id === 'M1' ? { ...person, disabled: true } : person))
    const rows = buildTreeRows(people)
    expect(ids(rows)).toEqual(['O', 'D1', 'E1', 'E2', 'L2', 'D2', 'M2', 'ADM', 'E3', 'Z'])
    expect(rows.find((row) => row.id === 'E1')?.depth).toBe(2)
    expect(rows.find((row) => row.id === 'D1')?.reportCount).toBe(3)
  })

  it('survives a loop in the data: nobody disappears or repeats', () => {
    const people = PEOPLE.map((person) => {
      if (person.id === 'D1') return { ...person, managerId: 'M1' }
      return person
    })
    const rows = ids(buildTreeRows(people, { showDisabled: true }))
    expect(new Set(rows).size).toBe(rows.length)
    expect(rows).toHaveLength(PEOPLE.length)
  })

  it('handles an empty company and a company without an owner', () => {
    expect(buildTreeRows([])).toEqual([])
    const noOwner = PEOPLE.filter((person) => person.id !== 'O')
    const rows = ids(buildTreeRows(noOwner))
    expect(rows).toContain('D1')
    expect(rows).toContain('E3')
    expect(new Set(rows).size).toBe(rows.length)
  })

  it('lists the branch nodes that can fold', () => {
    expect(new Set(branchIds(PEOPLE))).toEqual(new Set(['O', 'D1', 'D2', 'M1', 'M2']))
  })
})

describe('searchPeople', () => {
  it('returns everyone, active first, for an empty query', () => {
    const found = searchPeople(PEOPLE, '  ')
    expect(found).toHaveLength(PEOPLE.length)
    expect(found.at(-1)?.id).toBe('X')
  })

  it('matches words in the name or the job title, ignoring case and ё', () => {
    expect(ids(searchPeople(PEOPLE, 'инженер'))).toEqual(['E3', 'M2'])
    expect(ids(searchPeople(PEOPLE, 'ДИЗАЙНА менеджер'))).toEqual(['E1', 'E2'])
    expect(ids(searchPeople(PEOPLE, 'e3'))).toEqual(['E3'])
    expect(searchPeople(PEOPLE, 'нет такого')).toEqual([])
  })

  it('treats е and ё alike', () => {
    const people: TreePerson[] = [{ id: 'a', role: 'member', managerId: null, disabled: false, firstName: 'Артём', lastName: 'Фёдоров', jobTitle: '' }]
    expect(searchPeople(people, 'артем федоров')).toHaveLength(1)
    expect(searchPeople(people, 'ФЁДОРОВ')).toHaveLength(1)
  })

  it('keeps disabled people in the results, last', () => {
    expect(ids(searchPeople(PEOPLE, 'менеджер')).at(-1)).toBe('X')
  })
})

describe('searchTree', () => {
  const tree = (query: string, showDisabled = false) => {
    const { people, found } = searchTree(PEOPLE, query, showDisabled)
    const rows = buildTreeRows(people, { showDisabled })
    return { rows: ids(rows), depths: rows.map((row) => row.depth), found: [...found].sort() }
  }

  it('keeps the matches with the whole chain of their managers, in their places', () => {
    expect(tree('инженер')).toEqual({ rows: ['O', 'D2', 'M2', 'E3'], depths: [0, 1, 2, 3], found: ['E3', 'M2'] })
    expect(tree('дизайн')).toEqual({ rows: ['O', 'D1', 'M1', 'E1', 'E2'], depths: [0, 1, 2, 3, 3], found: ['E1', 'E2', 'M1'] })
  })

  it('leaves out the colleagues and reports of a match', () => {
    const { rows } = tree('помощник')
    expect(rows).toEqual(['O', 'D1', 'L2'])
    expect(tree('директор по сервису').rows).toEqual(['O', 'D2'])
  })

  it('finds the owner alone', () => {
    expect(tree('собственник')).toEqual({ rows: ['O'], depths: [0], found: ['O'] })
  })

  it('counts a disabled match only when disabled people are shown', () => {
    expect(tree('бывший')).toEqual({ rows: [], depths: [], found: [] })
    expect(tree('бывший', true)).toEqual({ rows: ['O', 'D1', 'M1', 'X'], depths: [0, 1, 2, 3], found: ['X'] })
    expect(tree('менеджер').found).toEqual(['E1', 'E2'])
  })

  it('hangs a match under its nearest shown manager when the manager is disabled and hidden', () => {
    const people = PEOPLE.map((person) => (person.id === 'M1' ? { ...person, disabled: true } : person))
    const { people: kept } = searchTree(people, 'E1')
    const rows = buildTreeRows(kept)
    expect(ids(rows)).toEqual(['O', 'D1', 'E1'])
    expect(rows.find((row) => row.id === 'E1')?.depth).toBe(2)
  })

  it('keeps someone without a manager under the owner, as the whole tree does', () => {
    expect(tree('ассистент')).toEqual({ rows: ['O', 'Z'], depths: [0, 1], found: ['Z'] })
  })

  it('survives a loop in the data', () => {
    const people = PEOPLE.map((person) => (person.id === 'D1' ? { ...person, managerId: 'M1' } : person))
    const rows = ids(buildTreeRows(searchTree(people, 'E1').people))
    expect(rows[0]).toBe('O')
    expect(rows).toContain('E1')
    expect(new Set(rows).size).toBe(rows.length)
  })

  it('finds nobody for a query nobody matches', () => {
    expect(tree('нет такого')).toEqual({ rows: [], depths: [], found: [] })
  })
})

describe('countPeople and personName', () => {
  it('counts active and disabled people', () => {
    expect(countPeople(PEOPLE)).toEqual({ active: 11, disabled: 1 })
    expect(countPeople([])).toEqual({ active: 0, disabled: 0 })
  })

  it('joins the name without stray spaces', () => {
    expect(personName({ firstName: 'Иван', lastName: 'Петров' })).toBe('Иван Петров')
    expect(personName({ firstName: 'Иван', lastName: '' })).toBe('Иван')
  })
})

describe('canEditCard', () => {
  const org = buildOrg(PEOPLE)
  const actor = (id: string, isAdmin = false) => ({ id, isAdmin })

  it('allows someone above, an admin, and never the person themselves', () => {
    expect(canEditCard(org, actor('D1'), 'E1')).toBe(true)
    expect(canEditCard(org, actor('O'), 'Z')).toBe(true)
    expect(canEditCard(org, actor('ADM', true), 'D1')).toBe(true)
    expect(canEditCard(org, actor('E1'), 'E1')).toBe(false)
    expect(canEditCard(org, actor('ADM', true), 'ADM')).toBe(false)
    // The owner has nobody above, so edits their own card.
    expect(canEditCard(org, actor('O', true), 'O')).toBe(true)
    expect(canEditCard(org, actor('E1'), 'E2')).toBe(false)
    expect(canEditCard(org, actor('M1'), 'D1')).toBe(false)
    expect(canEditCard(org, actor('D2'), 'E1')).toBe(false)
  })
})

describe('managerCandidates', () => {
  const actor = (id: string, isAdmin = false) => ({ id, isAdmin })

  it('limits a manager to themselves and their own branch, without the person and their reports', () => {
    expect(ids(managerCandidates(PEOPLE, actor('D1'), 'E1')).sort()).toEqual(['D1', 'E2', 'L2', 'M1'])
    // M1 under their own report is a loop; under themselves is nonsense.
    expect(ids(managerCandidates(PEOPLE, actor('D1'), 'M1')).sort()).toEqual(['D1', 'L2'])
  })

  it('lets an admin pick anyone active except the person and their subtree', () => {
    expect(ids(managerCandidates(PEOPLE, actor('ADM', true), 'M1')).sort()).toEqual(['ADM', 'D1', 'D2', 'E3', 'L2', 'M2', 'O', 'Z'])
  })

  it('never offers a disabled person', () => {
    expect(ids(managerCandidates(PEOPLE, actor('ADM', true), 'E3'))).not.toContain('X')
  })
})

describe('canSeeBirthDate', () => {
  const org = buildOrg(PEOPLE)
  const viewer = (id: string, isAdmin = false) => ({ id, isAdmin })

  it('the person, everyone above them and admins; nobody else', () => {
    expect(['E1', 'M1', 'D1', 'O'].map((id) => canSeeBirthDate(org, viewer(id, id === 'O'), 'E1'))).toEqual([true, true, true, true])
    expect(canSeeBirthDate(org, viewer('ADM', true), 'E1')).toBe(true)
    expect(['E2', 'L2', 'D2', 'M2', 'E3'].map((id) => canSeeBirthDate(org, viewer(id), 'E1'))).toEqual([false, false, false, false, false])
    expect(canSeeBirthDate(org, viewer('E1'), 'M1')).toBe(false)
  })
})

describe('canSeePulse', () => {
  const org = buildOrg(PEOPLE)
  const viewer = (id: string, isAdmin = false) => ({ id, isAdmin })

  it('the person, everyone above them and admins; not colleagues of the same level', () => {
    expect(['E1', 'M1', 'D1', 'O'].map((id) => canSeePulse(org, viewer(id, id === 'O'), 'E1'))).toEqual([true, true, true, true])
    expect(canSeePulse(org, viewer('ADM', true), 'E1')).toBe(true)
    expect(['E2', 'L2', 'D2', 'M2', 'E3'].map((id) => canSeePulse(org, viewer(id), 'E1'))).toEqual([false, false, false, false, false])
    expect(canSeePulse(org, viewer('E1'), 'M1')).toBe(false)
  })
})
