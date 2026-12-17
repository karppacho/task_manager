import { describe, expect, it } from 'vitest'
import { buildOrg, type DepartmentDto, type DirectoryItem, type DivisionDto, type Task, type UserDto } from '@task-manager/shared/model'
import {
  NO_UNIT_TITLE,
  activeTasksText,
  authorLabel,
  buildPlaceCards,
  buildTeam,
  canSeePlaces,
  closedDay,
  dueLeft,
  employeeTaskLists,
  findPeople,
  groupByUnit,
  onTimeShare,
  overdueText,
  overdueWord,
  peopleText,
  placeLabel,
  placesScope,
  remainingTone,
  searchCards,
  searchEmployeeLists,
  statusPlaque,
  tasksText,
  type PlacesData,
} from './model'

// 12:00 in Moscow on Thursday, 29 October 2026.
const NOW = new Date('2026-10-29T09:00:00Z')

const person = (id: string, over: Partial<UserDto> = {}): UserDto => ({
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
  lastLoginAt: null,
  isAdmin: false,
  disabled: false,
  avatarVersion: null,
  divisionScope: 'unspecified',
  divisionIds: [],
  headedUnitIds: [],
  workSchedule: null,
  ...over,
})

const UNITS: DirectoryItem[] = [
  { id: 'tax', name: 'Поддержка' },
  { id: 'design', name: 'Дизайн' },
  { id: 'hr', name: 'HR' },
]
const OFFICES: DirectoryItem[] = [
  { id: 'o1', name: 'Офис 1' },
  { id: 'o2', name: 'Офис 2' },
  { id: 'o3', name: 'Склад' },
]

function company(extra: UserDto[] = [], replace: Record<string, Partial<UserDto>> = {}): PlacesData {
  const base: UserDto[] = [
    person('owner', { role: 'owner', managerId: null, isAdmin: true, officeId: 'o1', firstName: 'Собственник' }),
    person('d1', { managerId: 'owner', unitId: 'tax', officeId: 'o1', firstName: 'Анна', lastName: 'Белова', jobTitle: 'Директор поддержки' }),
    person('d2', { managerId: 'owner', unitId: 'design', officeId: 'o2', firstName: 'Олег', lastName: 'Орлов', jobTitle: 'Директор дизайна' }),
    person('m1', { managerId: 'd1', unitId: 'tax', officeId: 'o1', firstName: 'Иван', lastName: 'Яковлев', jobTitle: 'Диспетчер' }),
    person('m2', { managerId: 'd1', unitId: 'tax', officeId: null, firstName: 'Пётр', lastName: 'Ершов', jobTitle: 'Специалист' }),
    person('m3', { managerId: 'd1', unitId: 'tax', officeId: 'o2', firstName: 'Мария', lastName: 'Егорова', jobTitle: 'Менеджер' }),
    person('x', { managerId: 'd1', unitId: 'tax', officeId: 'o3', firstName: 'Ушёл', lastName: 'Давно', disabled: true }),
    person('e1', { managerId: 'd2', unitId: 'design', officeId: 'o2', firstName: 'Елена', lastName: 'Ильина', jobTitle: 'Менеджер дизайна' }),
    person('n1', { managerId: 'd2', unitId: null, officeId: null, firstName: 'Нина', lastName: 'Орехова' }),
    ...extra,
  ].map((user) => ({ ...user, ...replace[user.id] }))
  return {
    users: new Map(base.map((user) => [user.id, user])),
    org: buildOrg(base),
    units: new Map(UNITS.map((unit) => [unit.id, unit])),
    offices: new Map(OFFICES.map((office) => [office.id, office])),
  }
}

const user = (data: PlacesData, id: string): UserDto => data.users.get(id)!
const ids = (people: readonly UserDto[]) => people.map((p) => p.id)

let counter = 0
function task(over: Partial<Task> = {}): Task {
  counter += 1
  return {
    id: `t${counter}`,
    parentId: null,
    title: `Задача ${counter}`,
    description: '',
    authorId: 'owner',
    responsibleId: 'm1',
    divisionScope: 'unspecified',
    divisionId: null,
    coexecutorIds: [],
    observerIds: [],
    status: 'in_progress',
    priority: 'medium',
    dueDate: '2026-11-05',
    dueTime: null,
    startDate: null,
    requiresDocument: false,
    requireResultComment: false,
    resultComment: null,
    lastSubmittedAt: null,
    cancelled: false,
    createdAt: '2026-10-27T09:00:00.000Z',
    updatedAt: '2026-10-27T09:00:00.000Z',
    completedAt: null,
    seenAt: null,
    startedAt: null,
    declinedAt: null,
    declineComment: null,
    attachmentCount: 0,
    checklist: { done: 0, total: 0 },
    subtasks: { done: 0, total: 0 },
    commentCount: 0,
    ...over,
  }
}

describe('placesScope', () => {
  it('is the whole company for the owner, an administrator and a holder of right 5; disabled people are left out', () => {
    const data = company([person('adm', { isAdmin: true }), person('hr1', { rights: ['see_all_tasks'] })])
    for (const id of ['owner', 'adm', 'hr1']) {
      const scope = placesScope(user(data, id), data)
      expect(scope.whole).toBe(true)
      expect(ids(scope.people)).toContain('n1')
      expect(ids(scope.people)).not.toContain('x')
    }
    expect(ids(placesScope(user(data, 'owner'), data).people)).toContain('owner')
  })

  it('is the active people below the viewer for anyone else — neither the viewer nor colleagues nor those above', () => {
    const data = company()
    const scope = placesScope(user(data, 'd1'), data)
    expect(scope.whole).toBe(false)
    expect(ids(scope.people).sort()).toEqual(['m1', 'm2', 'm3'])
  })

  it('does not widen for rights that are not 5', () => {
    const data = company([person('hr2', { rights: ['see_pulse', 'edit_tasks'], managerId: 'owner' })])
    expect(placesScope(user(data, 'hr2'), data).whole).toBe(false)
  })
})

describe('canSeePlaces', () => {
  it('lets in the owner, administrators and holders of right 5 whatever the offices', () => {
    const data = company([person('hr1', { rights: ['see_all_tasks'], managerId: 'owner' })], { d1: { officeId: null }, d2: { officeId: null } })
    expect(canSeePlaces(user(data, 'owner'), data)).toBe(true)
    expect(canSeePlaces(user(data, 'hr1'), data)).toBe(true)
  })

  it('lets in a manager with two or more different offices below', () => {
    const data = company()
    expect(canSeePlaces(user(data, 'd1'), data)).toBe(true)
  })

  it('keeps out a manager whose branch has one office, however many people sit in it', () => {
    const data = company([], { m3: { officeId: 'o1' } })
    expect(canSeePlaces(user(data, 'd1'), data)).toBe(false)
  })

  it('does not count the viewer’s own office, people without an office, disabled people or offices the directory lacks', () => {
    // d1 sits in office 1; below: m1 in office 1, m2 and m3 without, x (disabled) in a warehouse, a stranger in an unknown office.
    const data = company([person('z', { managerId: 'd1', officeId: 'gone' })], { m3: { officeId: null }, m1: { officeId: 'o2' } })
    expect(canSeePlaces(user(data, 'd1'), data)).toBe(false)
  })

  it('keeps out someone with no reports and a person on the same level', () => {
    const data = company()
    expect(canSeePlaces(user(data, 'm1'), data)).toBe(false)
    expect(canSeePlaces(user(data, 'd2'), data)).toBe(false)
  })
})

describe('buildPlaceCards', () => {
  const whole = (data: PlacesData) => placesScope(user(data, 'owner'), data).people

  it('keeps office cards distinct while all-division departments use their own name; «Без отдела» stays last', () => {
    const data = company()
    const cards = buildPlaceCards(whole(data), data, [], NOW)
    expect(cards.map((c) => c.title)).toEqual(['Поддержка', 'Поддержка', 'Поддержка', 'Дизайн', 'Без отдела'])
    expect(cards.map((c) => c.address)).toEqual(['Офис 1', 'Офис 2', 'без офиса', 'Офис 2', undefined])
    expect(cards.map((c) => c.members.length)).toEqual([2, 1, 1, 2, 2])
  })

  it('keeps one card for a department nobody has an office in, named by the department alone', () => {
    const data = company([person('h1', { unitId: 'hr', officeId: null }), person('h2', { unitId: 'hr', officeId: null })])
    const hr = buildPlaceCards(whole(data), data, [], NOW).filter((c) => c.unitId === 'hr')
    expect(hr).toHaveLength(1)
    expect(hr[0]!.title).toBe('HR')
    expect(ids(hr[0]!.members)).toEqual(['h1', 'h2'])
  })

  it('has no «Без отдела» when everyone has a department', () => {
    const data = company([], { owner: { unitId: 'tax' }, n1: { unitId: 'design' } })
    expect(buildPlaceCards(whole(data), data, [], NOW).map((c) => c.title)).not.toContain('Без отдела')
  })

  it('puts people without a department in one card whatever their offices', () => {
    const data = company([], { n1: { officeId: 'o2' } })
    const none = buildPlaceCards(whole(data), data, [], NOW).filter((c) => c.unitId === null)
    expect(none).toHaveLength(1)
    expect(ids(none[0]!.members).sort()).toEqual(['n1', 'owner'])
  })

  it('counts active people, open tasks of the members and the late ones by the board’s rule', () => {
    const data = company()
    const tasks = [
      task({ responsibleId: 'm1', dueDate: '2026-10-28' }), // late
      task({ responsibleId: 'm1', dueDate: '2026-10-30' }),
      task({ responsibleId: 'd1', dueDate: '2026-10-29', dueTime: '11:00' }), // late by the minute
      task({ responsibleId: 'm1', status: 'done', dueDate: '2026-10-20', completedAt: '2026-10-21T09:00:00.000Z' }), // closed
      task({ responsibleId: 'e1', dueDate: '2026-10-27' }), // late, another card
      task({ responsibleId: 'x', dueDate: '2026-10-27' }), // a disabled person is nobody’s load here
      task({ responsibleId: 'owner', dueDate: '2026-12-01' }),
      task({ responsibleId: 'm3', coexecutorIds: ['m1'], dueDate: '2026-11-03' }), // m1 is only a coexecutor
    ]
    const byKey = Object.fromEntries(buildPlaceCards(whole(data), data, tasks, NOW).map((c) => [c.key, c]))
    expect(byKey['tax|o1']).toMatchObject({ tasks: 3, overdue: 2 })
    expect(byKey['tax|o2']).toMatchObject({ tasks: 1, overdue: 0 })
    expect(byKey['tax|']).toMatchObject({ tasks: 0, overdue: 0 })
    expect(byKey['design|o2']).toMatchObject({ tasks: 1, overdue: 1 })
    expect(byKey['none']).toMatchObject({ tasks: 1, overdue: 0 })
  })

  it('counts a declined or document-less task as open: the board does', () => {
    const data = company()
    const tasks = [task({ responsibleId: 'm2', status: 'new', declinedAt: '2026-10-28T09:00:00.000Z', dueDate: '2026-10-28' })]
    const cards = buildPlaceCards(whole(data), data, tasks, NOW)
    expect(cards.find((c) => c.unitId === 'tax' && c.officeId === null)).toMatchObject({ tasks: 1, overdue: 1 })
  })

  it('draws only the viewer’s branch for a manager', () => {
    const data = company()
    const cards = buildPlaceCards(placesScope(user(data, 'd1'), data).people, data, [], NOW)
    expect(cards.map((c) => c.title)).toEqual(['Поддержка', 'Поддержка', 'Поддержка'])
    expect(cards.flatMap((c) => ids(c.members)).sort()).toEqual(['m1', 'm2', 'm3'])
  })

  it('treats a department or office the directory lacks as none', () => {
    const data = company([person('w', { unitId: 'gone', officeId: 'gone' })])
    const card = buildPlaceCards(whole(data), data, [], NOW).find((c) => ids(c.members).includes('w'))!
    expect(card.title).toBe('Без отдела')
  })

  it('keeps the order of the directory for departments and sorts offices by name', () => {
    const data = company([person('w', { unitId: 'tax', officeId: 'o3' })])
    const cards = buildPlaceCards(whole(data), data, [], NOW)
    // «Склад» sorts after «Офис 1» and «Офис 2» by name; the department «Поддержка» stays before «Дизайн».
    expect(cards.slice(0, 4).map(c => [c.unitId, c.officeId])).toEqual([['tax', 'o1'], ['tax', 'o2'], ['tax', 'o3'], ['tax', null]])
    expect(cards.findIndex(c => c.unitId === 'design')).toBeGreaterThan(cards.findIndex(c => c.unitId === 'tax' && c.officeId === null))
  })
})

describe('office division cards', () => {
  function fixture(): PlacesData {
    const people = [
      person('owner', { role: 'owner', managerId: null }),
      person('lead', { unitId: 'shared-unit', officeId: 'office', divisionScope: 'all' }),
      person('projectB', { managerId: 'lead', unitId: 'new-unit', officeId: 'office', divisionScope: 'selected', divisionIds: ['projectB'] }),
      person('projectC', { managerId: 'lead', unitId: 'new-unit', officeId: 'office', divisionScope: 'selected', divisionIds: ['projectC'] }),
      person('both', { managerId: 'lead', unitId: 'new-unit', officeId: 'office', divisionScope: 'selected', divisionIds: ['projectB', 'projectC'] }),
      person('all', { managerId: 'lead', unitId: 'new-unit', officeId: 'office', divisionScope: 'all' }),
      person('unknown', { managerId: 'lead', unitId: 'new-unit', officeId: 'office' }),
      person('outside', { unitId: 'new-unit', officeId: 'other-office', divisionScope: 'selected', divisionIds: ['projectB'] }),
      person('disabled', { managerId: 'lead', unitId: 'new-unit', officeId: 'office', divisionScope: 'all', disabled: true }),
    ]
    const units = new Map<string, DepartmentDto>([
      ['new-unit', { id: 'new-unit', name: 'Новый отдел', divisionScope: 'selected', divisionIds: ['projectB', 'projectC'], headUserId: null }],
      ['shared-unit', { id: 'shared-unit', name: 'Общий сервис', divisionScope: 'all', divisionIds: [], headUserId: null }],
    ])
    const divisions = new Map<string, DivisionDto>(['projectB', 'projectC', 'unlinked'].map((id, sort) => [id, {
      id, name: id === 'projectB' ? 'Проект Бета' : id === 'projectC' ? 'Проект Гамма' : 'Не связанное', sort, archivedAt: null, officeIds: [],
    }]))
    return { users: new Map(people.map(p => [p.id, p])), org: buildOrg(people), units, divisions, offices: new Map([
      ['office', { id: 'office', name: 'Общий офис', address: 'Один адрес, 14', divisionIds: ['projectB', 'projectC'] }],
      ['other-office', { id: 'other-office', name: 'Другой офис', address: null, divisionIds: ['projectB'] }],
      ['empty-office', { id: 'empty-office', name: 'Пустая площадка', divisionIds: ['projectB', 'projectC'] }],
    ]) }
  }
  const visible = (data: PlacesData, viewer = 'owner') => placesScope(data.users.get(viewer)!, data).people
  const inSharedOffice = (data: PlacesData, tasks: Task[] = []) => buildPlaceCards(visible(data), data, tasks, NOW).filter(card => card.unitId === 'new-unit' && card.officeId === 'office')

  it('splits a shared office into distinct, stable division cards for any department name', () => {
    const data = fixture()
    const cards = inSharedOffice(data)
    expect(cards.map(card => card.title)).toEqual(['Проект Бета', 'Проект Гамма', 'Не указано'])
    expect(cards.slice(0, 2).map(card => card.address)).toEqual(['Один адрес, 14', 'Один адрес, 14'])
    expect(cards[0]!.key).not.toBe(cards[1]!.key)
    expect(ids(cards[0]!.members)).toEqual(['projectB', 'both', 'all'])
    expect(ids(cards[1]!.members)).toEqual(['projectC', 'both', 'all'])
    expect(ids(cards[2]!.members)).toEqual(['unknown'])
    expect(inSharedOffice(data).map(card => card.key)).toEqual(cards.map(card => card.key))
  })

  it('names any all-division department by the department, without duplicating its office for each division', () => {
    const data = fixture()
    const cards = buildPlaceCards(visible(data), data, [], NOW).filter(card => card.unitId === 'shared-unit')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ title: 'Общий сервис', divisionId: null, officeId: 'office' })
  })

  it('keeps every visible task of a multi-division employee in each card, including company and unspecified tasks', () => {
    const data = fixture()
    const tasks = [
      task({ responsibleId: 'both', divisionScope: 'division', divisionId: 'projectB', dueDate: '2026-10-28' }),
      task({ responsibleId: 'both', divisionScope: 'division', divisionId: 'projectC' }),
      task({ responsibleId: 'both', divisionScope: 'company' }),
      task({ responsibleId: 'both', divisionScope: 'unspecified' }),
      task({ responsibleId: 'both', status: 'done' }),
      task({ responsibleId: 'disabled', dueDate: '2026-10-28' }),
      task({ responsibleId: 'outside', dueDate: '2026-10-28' }),
    ]
    for (const card of inSharedOffice(data, tasks).filter(card => card.divisionId)) {
      expect(card).toMatchObject({ tasks: 4, overdue: 1 })
      expect(buildTeam(card.members, tasks, NOW).find(member => member.user.id === 'both')).toMatchObject({ tasks: 4, overdue: 1 })
    }
  })

  it('does not widen branch visibility or create cards for offices with no visible people', () => {
    const data = fixture()
    const cards = buildPlaceCards(visible(data, 'lead'), data, [], NOW)
    expect(new Set(cards.flatMap(card => ids(card.members)))).toEqual(new Set(['projectB', 'projectC', 'both', 'all', 'unknown']))
    expect(cards.every(card => card.officeId === 'office' && card.unitId === 'new-unit')).toBe(true)
  })

  it('requires real office links and department coverage; unmatched people remain visible without an invented division', () => {
    const data = fixture()
    const offices = new Map(data.offices)
    offices.set('office', { id: 'office', name: 'Общий офис', divisionIds: ['projectC', 'unlinked', 'missing'] })
    const cards = inSharedOffice({ ...data, offices })
    expect(cards.map(card => card.title)).toEqual(['Проект Гамма', 'Не указано'])
    expect(ids(cards.find(card => card.divisionId === null)!.members)).toEqual(['projectB', 'unknown'])
    const noLinks = new Map(offices)
    noLinks.set('office', { id: 'office', name: 'Общий офис', divisionIds: [] })
    const unassigned = inSharedOffice({ ...data, offices: noLinks })
    expect(unassigned).toHaveLength(1)
    expect(ids(unassigned[0]!.members)).toEqual(['projectB', 'projectC', 'both', 'all', 'unknown'])
  })

  it('finds division cards by the division, hidden department/office names and explicit address', () => {
    const data = fixture()
    const cards = inSharedOffice(data)
    expect(searchCards(cards, 'Проект Бета')).toEqual([cards[0]])
    expect(searchCards(cards, 'новый общий офис 14')).toEqual(cards)
    expect(searchCards(cards, 'Несуществующий офис')).toEqual([])
  })

  it('keeps an explicit address when it also occurs in the old office name, and distinguishes offices without an address', () => {
    const data = fixture()
    const offices = new Map(data.offices)
    offices.set('office', { id: 'office', name: 'Общий офис · Один адрес, 14', address: 'Один адрес, 14', divisionIds: ['projectB', 'projectC'] })
    const cards = buildPlaceCards(visible(data), { ...data, offices }, [], NOW)
    expect(cards.filter(card => card.officeId === 'office').every(card => card.address === 'Один адрес, 14')).toBe(true)
    expect(cards.find(card => card.officeId === 'other-office')?.address).toBe('Другой офис')
  })
})

describe('groupByUnit', () => {
  const whole = (data: PlacesData) => placesScope(user(data, 'owner'), data).people
  const sectionsOf = (data: PlacesData) => groupByUnit(buildPlaceCards(whole(data), data, [], NOW), data)

  it('puts the cards under their departments in the order of the directory, «Без отдела» last', () => {
    const data = company([person('h1', { unitId: 'hr', officeId: null })])
    const sections = sectionsOf(data)
    expect(sections.map((s) => s.title)).toEqual(['Поддержка', 'Дизайн', 'HR', 'Без отдела'])
    expect(sections.map((s) => s.key)).toEqual(['tax', 'design', 'hr', 'none'])
    expect(sections.map((s) => s.cards.map((c) => c.title))).toEqual([
      ['Поддержка', 'Поддержка', 'Поддержка'],
      ['Дизайн'],
      ['HR'],
      ['Без отдела'],
    ])
  })

  it('keeps a department with two offices in one section, «без офиса» among them', () => {
    const [support] = sectionsOf(company())
    expect(support!.cards.map((c) => c.officeId)).toEqual(['o1', 'o2', null])
    expect(new Set(support!.cards.map((c) => c.unitId))).toEqual(new Set(['tax']))
  })

  it('names «Без отдела» as the text of the screen says', () => {
    expect(NO_UNIT_TITLE).toBe('Без отдела')
    expect(sectionsOf(company()).at(-1)!.title).toBe(NO_UNIT_TITLE)
  })

  it('has no section for a department nobody in the scope belongs to, nor «Без отдела» when everyone has a department', () => {
    const data = company([], { owner: { unitId: 'tax' }, n1: { unitId: 'design' } })
    expect(sectionsOf(data).map((s) => s.title)).toEqual(['Поддержка', 'Дизайн'])
  })

  it('draws only the viewer’s branch for a manager: one department, its offices', () => {
    const data = company()
    const cards = buildPlaceCards(placesScope(user(data, 'd1'), data).people, data, [], NOW)
    expect(groupByUnit(cards, data).map((s) => [s.title, s.cards.length])).toEqual([['Поддержка', 3]])
  })

  it('puts a card of a department the directory lacks with the people without a department, and is empty without cards', () => {
    const data = company()
    const stray = { key: 'gone|', title: 'Старый отдел', unitId: 'gone', officeId: null, members: [], tasks: 0, overdue: 0 }
    expect(groupByUnit([stray], data).map((s) => [s.key, s.title])).toEqual([['none', 'Без отдела']])
    expect(groupByUnit([], data)).toEqual([])
  })
})

describe('buildTeam', () => {
  it('puts people with late tasks first, then goes by surname', () => {
    const data = company([person('p1', { managerId: 'd1', firstName: 'Олег', lastName: 'Абрамов' }), person('p2', { managerId: 'd1', firstName: 'Зоя', lastName: 'Ёлкина' })])
    const members = ['m1', 'm2', 'm3', 'p1', 'p2'].map((id) => user(data, id))
    const tasks = [task({ responsibleId: 'm1', dueDate: '2026-10-20' }), task({ responsibleId: 'p2', dueDate: '2026-10-20' }), task({ responsibleId: 'm1', dueDate: '2026-11-20' })]
    const team = buildTeam(members, tasks, NOW)
    // Late: Ёлкина and Яковлев, by surname; the rest: Абрамов, Егорова, Ершов.
    expect(team.map((m) => m.user.id)).toEqual(['p2', 'm1', 'p1', 'm3', 'm2'])
    expect(team.find((m) => m.user.id === 'm1')).toMatchObject({ tasks: 2, overdue: 1 })
    expect(team.find((m) => m.user.id === 'p1')).toMatchObject({ tasks: 0, overdue: 0 })
  })

  it('sorts the first name when surnames are equal, and a person without a surname first', () => {
    const data = company([person('p1', { firstName: 'Борис', lastName: 'Орлов' }), person('p2', { firstName: 'Антон', lastName: 'Орлов' })])
    const team = buildTeam([user(data, 'p1'), user(data, 'p2'), user(data, 'owner')], [], NOW)
    expect(team.map((m) => m.user.id)).toEqual(['owner', 'p2', 'p1'])
  })
})

describe('employeeTaskLists', () => {
  const day = (offset: number, hhmm = '09:00') => {
    const base = Date.parse('2026-10-29T00:00:00Z') + offset * 86_400_000
    return `${new Date(base).toISOString().slice(0, 10)}T${hhmm}:00.000Z`
  }

  it('lists the open tasks of the person as their responsible, the earliest deadline first', () => {
    const tasks = [
      task({ id: 'later', responsibleId: 'm1', dueDate: '2026-11-10' }),
      task({ id: 'late', responsibleId: 'm1', dueDate: '2026-10-25' }),
      task({ id: 'soon', responsibleId: 'm1', dueDate: '2026-10-30', dueTime: '10:00' }),
      task({ id: 'other', responsibleId: 'm2', dueDate: '2026-10-30' }),
      task({ id: 'coexec', responsibleId: 'm2', coexecutorIds: ['m1'], dueDate: '2026-10-30' }),
      task({ id: 'closed', responsibleId: 'm1', status: 'done', completedAt: day(-1) }),
    ]
    expect(employeeTaskLists(tasks, 'm1', 'owner', NOW).all.map((t) => t.id)).toEqual(['late', 'soon', 'later'])
  })

  it('splits «От <я>» and «Создал сам» by author within the open ones', () => {
    const tasks = [
      task({ id: 'from-me', responsibleId: 'm1', authorId: 'owner' }),
      task({ id: 'by-self', responsibleId: 'm1', authorId: 'm1' }),
      task({ id: 'by-boss', responsibleId: 'm1', authorId: 'd1' }),
      task({ id: 'from-me-closed', responsibleId: 'm1', authorId: 'owner', status: 'done', completedAt: day(-2) }),
      task({ id: 'by-me-for-other', responsibleId: 'm2', authorId: 'owner' }),
    ]
    const lists = employeeTaskLists(tasks, 'm1', 'owner', NOW)
    expect(lists.fromViewer.map((t) => t.id)).toEqual(['from-me'])
    expect(lists.self.map((t) => t.id)).toEqual(['by-self'])
    expect(lists.all.map((t) => t.id).sort()).toEqual(['by-boss', 'by-self', 'from-me'])
    // On their own page both narrow to the same tasks.
    const own = employeeTaskLists(tasks, 'm1', 'm1', NOW)
    expect(own.fromViewer.map((t) => t.id)).toEqual(own.self.map((t) => t.id))
  })

  it('lists the tasks closed in the last 30 Moscow days, the latest first', () => {
    const tasks = [
      task({ id: 'today', responsibleId: 'm1', status: 'done', completedAt: day(0, '06:00') }),
      task({ id: 'edge-in', responsibleId: 'm1', status: 'done', completedAt: day(-29, '12:00') }),
      task({ id: 'edge-out', responsibleId: 'm1', status: 'done', completedAt: day(-30, '12:00') }),
      task({ id: 'week', responsibleId: 'm1', status: 'done', completedAt: day(-7) }),
      task({ id: 'cancelled', responsibleId: 'm1', status: 'done', cancelled: true, completedAt: day(-1) }),
      task({ id: 'never-stamped', responsibleId: 'm1', status: 'done', completedAt: null }),
      task({ id: 'other', responsibleId: 'm2', status: 'done', completedAt: day(-1) }),
    ]
    expect(employeeTaskLists(tasks, 'm1', 'owner', NOW).done.map((t) => t.id)).toEqual(['today', 'cancelled', 'week', 'edge-in'])
  })

  it('counts the Moscow day, not the UTC one, at the edge of the window', () => {
    // 21:30 UTC on 29 September is already 30 September in Moscow, the first day of the window (29 Oct − 29 days); 20:30 is not.
    const tasks = [
      task({ id: 'in', responsibleId: 'm1', status: 'done', completedAt: '2026-09-29T21:30:00.000Z' }),
      task({ id: 'out', responsibleId: 'm1', status: 'done', completedAt: '2026-09-29T20:30:00.000Z' }),
    ]
    expect(employeeTaskLists(tasks, 'm1', 'owner', NOW).done.map((t) => t.id)).toEqual(['in'])
  })

  it('includes subtasks of the person as tasks', () => {
    const tasks = [task({ id: 'sub', parentId: 'parent', responsibleId: 'm1' })]
    expect(employeeTaskLists(tasks, 'm1', 'owner', NOW).all.map((t) => t.id)).toEqual(['sub'])
  })
})

describe('searchEmployeeLists', () => {
  const tasks = [
    task({ id: 'report', responsibleId: 'm1', authorId: 'owner', title: 'Отчёт по дизайну', description: '' }),
    task({ id: 'equipment', responsibleId: 'm1', authorId: 'm1', title: 'Проверка техники', description: 'Отчет о проверке в конце дня' }),
    task({ id: 'call', responsibleId: 'm1', authorId: 'owner', title: 'Позвонить клиенту', description: '' }),
    task({ id: 'closed', responsibleId: 'm1', authorId: 'owner', title: 'Старый отчёт', status: 'done', completedAt: '2026-10-28T09:00:00.000Z' }),
  ]
  const lists = employeeTaskLists(tasks, 'm1', 'owner', NOW)
  const ids = (list: Task[]) => list.map((t) => t.id).sort()

  it('keeps the tasks with every word in the title or the description, ё as е, in every list', () => {
    const found = searchEmployeeLists(lists, 'ОТЧЕТ')
    expect(ids(found.all)).toEqual(['equipment', 'report'])
    expect(ids(found.fromViewer)).toEqual(['report'])
    expect(ids(found.self)).toEqual(['equipment'])
    expect(ids(found.done)).toEqual(['closed'])
    expect(ids(searchEmployeeLists(lists, 'отчёт дизайн').all)).toEqual(['report'])
  })

  it('leaves the lists as they are for an empty query and finds nothing for a foreign word', () => {
    expect(searchEmployeeLists(lists, '  ')).toBe(lists)
    expect(searchEmployeeLists(lists, 'бухгалтерия').all).toEqual([])
  })
})

describe('dueLeft', () => {
  const due = (dueDate: string, dueTime: string | null, createdAt = '2026-10-27T09:00:00.000Z') => ({ status: 'in_progress' as const, dueDate, dueTime, createdAt })

  it('says hours while a deadline is under two days away', () => {
    expect(dueLeft(due('2026-10-29', '15:00'), NOW)).toMatchObject({ overdue: false, label: 'Осталось 3 ч' })
    expect(dueLeft(due('2026-10-30', '18:00'), NOW)).toMatchObject({ label: 'Осталось 30 ч' })
  })

  it('rounds up and never says 0 ч', () => {
    expect(dueLeft(due('2026-10-29', '12:20'), NOW).label).toBe('Осталось 1 ч')
    expect(dueLeft(due('2026-10-29', '15:01'), NOW).label).toBe('Осталось 4 ч')
    expect(dueLeft(due('2026-10-29', '11:50'), NOW)).toMatchObject({ overdue: true, label: 'Просрочка 1 ч' })
  })

  it('switches to days at two days', () => {
    expect(dueLeft(due('2026-10-31', '12:00'), NOW).label).toBe('Осталось 2 дн.')
    expect(dueLeft(due('2026-10-31', '11:59'), NOW).label).toBe('Осталось 48 ч')
    expect(dueLeft(due('2026-11-05', '12:00'), NOW).label).toBe('Осталось 7 дн.')
  })

  it('shows a late task in red hours, as «Просрочка 21 ч»', () => {
    expect(dueLeft(due('2026-10-28', '15:00'), NOW)).toMatchObject({ overdue: true, label: 'Просрочка 21 ч', ratio: 1 })
  })

  it('uses days for a task late by two days or more', () => {
    expect(dueLeft(due('2026-10-20', '09:00'), NOW)).toMatchObject({ overdue: true, label: 'Просрочка 10 дн.' })
  })

  it('takes the end of the day as the deadline when there is no time', () => {
    // Moscow midnight at the end of the day is 12 hours away.
    expect(dueLeft(due('2026-10-29', null), NOW)).toMatchObject({ overdue: false, label: 'Осталось 12 ч' })
    // The board counts a date-only task as late from 00:00 of the next day.
    expect(dueLeft(due('2026-10-28', null), NOW)).toMatchObject({ overdue: true, label: 'Просрочка 12 ч' })
  })

  it('measures the bar from setting the task to its deadline', () => {
    // Set 27 Oct 12:00 Moscow, due 29 Oct 15:00: 51 hours, 48 of them gone.
    const left = dueLeft(due('2026-10-29', '15:00', '2026-10-27T09:00:00.000Z'), NOW)
    expect(left.ratio).toBeCloseTo(48 / 51, 5)
  })

  it('starts the bar empty for a task set just now, and fills it for a deadline that was never ahead', () => {
    expect(dueLeft(due('2026-10-30', '12:00', NOW.toISOString()), NOW).ratio).toBe(0)
    expect(dueLeft(due('2026-10-29', '15:00', '2026-10-29T12:30:00.000Z'), NOW).ratio).toBe(1)
  })
})

describe('remainingTone', () => {
  const open = (dueDate: string, dueTime: string | null = null, status: 'new' | 'in_progress' | 'done' = 'in_progress') => ({ status, dueDate, dueTime })

  it('is red for a late task: by the minute with a time, from the next day without one', () => {
    expect(remainingTone(open('2026-10-28'), NOW)).toBe('late')
    expect(remainingTone(open('2026-10-29', '11:00'), NOW)).toBe('late')
    expect(remainingTone(open('2026-10-20', '09:00', 'new'), NOW)).toBe('late')
  })

  it('is yellow while the deadline is today, whether or not it has a time', () => {
    expect(remainingTone(open('2026-10-29'), NOW)).toBe('today')
    expect(remainingTone(open('2026-10-29', '15:00'), NOW)).toBe('today')
    expect(remainingTone(open('2026-10-29', '12:00'), NOW)).toBe('today')
  })

  it('is grey for the rest, and for a closed task whatever its deadline was', () => {
    expect(remainingTone(open('2026-10-30'), NOW)).toBe('calm')
    expect(remainingTone(open('2026-11-20', '10:00'), NOW)).toBe('calm')
    expect(remainingTone(open('2026-10-20', null, 'done'), NOW)).toBe('calm')
    expect(remainingTone(open('2026-10-29', '15:00', 'done'), NOW)).toBe('calm')
  })

  it('counts the Moscow day, not the UTC one', () => {
    // 22:30 UTC on the 29th is 01:30 on the 30th in Moscow: a task due on the 30th is then due today.
    const late = new Date('2026-10-29T22:30:00Z')
    expect(remainingTone(open('2026-10-30'), late)).toBe('today')
    expect(remainingTone(open('2026-10-29'), late)).toBe('late')
  })
})

describe('statusPlaque', () => {
  const row = (over: Partial<Pick<Task, 'status' | 'cancelled' | 'dueDate' | 'dueTime'>> = {}) => ({ status: 'in_progress' as const, cancelled: false, dueDate: '2026-11-05', dueTime: null, ...over })

  it('says «Просрочена» in red for an open task that is late, whatever its status', () => {
    expect(statusPlaque(row({ dueDate: '2026-10-28' }), NOW)).toEqual({ label: 'Просрочена', tone: 'late' })
    expect(statusPlaque(row({ status: 'new', dueDate: '2026-10-29', dueTime: '11:00' }), NOW)).toEqual({ label: 'Просрочена', tone: 'late' })
  })

  it('gives the other statuses the tone the board gives them', () => {
    expect(statusPlaque(row(), NOW)).toEqual({ label: 'В работе', tone: 'blue' })
    expect(statusPlaque(row({ status: 'new' }), NOW)).toEqual({ label: 'Ожидает принятия', tone: 'slate' })
    expect(statusPlaque(row({ status: 'done' }), NOW)).toEqual({ label: 'Завершена', tone: 'green' })
  })

  it('does not call a closed task late, and says a cancelled one is cancelled', () => {
    expect(statusPlaque(row({ status: 'done', dueDate: '2026-10-01' }), NOW)).toEqual({ label: 'Завершена', tone: 'green' })
    expect(statusPlaque(row({ status: 'done', cancelled: true, dueDate: '2026-10-01' }), NOW)).toEqual({ label: 'Отменена', tone: 'sand' })
  })
})

describe('authorLabel', () => {
  it('says «От меня» for the viewer’s tasks, «Сам» for the employee’s own, and the name for anyone else', () => {
    expect(authorLabel('owner', 'm1', 'owner', 'Собственник')).toBe('От меня')
    expect(authorLabel('m1', 'm1', 'owner', 'Иван Яковлев')).toBe('Сам')
    expect(authorLabel('d1', 'm1', 'owner', 'Анна Белова')).toBe('Анна Белова')
  })

  it('says «Сам» on one’s own page, where «От меня» would be the same tasks', () => {
    expect(authorLabel('m1', 'm1', 'm1', 'Иван Яковлев')).toBe('Сам')
    expect(authorLabel('d1', 'm1', 'm1', 'Анна Белова')).toBe('Анна Белова')
  })
})

describe('onTimeShare and closedDay', () => {
  it('is a whole percent, or null when nothing was done', () => {
    expect(onTimeShare({ done: 0, doneOnTime: 0 })).toBeNull()
    expect(onTimeShare({ done: 6, doneOnTime: 5 })).toBe(83)
    expect(onTimeShare({ done: 3, doneOnTime: 3 })).toBe(100)
    expect(onTimeShare({ done: 4, doneOnTime: 0 })).toBe(0)
  })

  it('reads the Moscow day of a closing', () => {
    expect(closedDay({ completedAt: '2026-10-28T22:30:00.000Z' })).toBe('2026-10-29')
    expect(closedDay({ completedAt: null })).toBeNull()
  })
})

describe('peopleText and tasksText', () => {
  it('decline by the count', () => {
    expect(['0', '1', '2', '5', '11', '12', '21', '22', '25'].map((n) => peopleText(Number(n)))).toEqual([
      '0 сотрудников',
      '1 сотрудник',
      '2 сотрудника',
      '5 сотрудников',
      '11 сотрудников',
      '12 сотрудников',
      '21 сотрудник',
      '22 сотрудника',
      '25 сотрудников',
    ])
    expect([0, 1, 3, 11, 30, 31].map(tasksText)).toEqual(['0 задач', '1 задача', '3 задачи', '11 задач', '30 задач', '31 задача'])
  })
})

describe('overdueText and activeTasksText', () => {
  it('make the plaque agree with the count: «1 просрочена», «2 просрочены», «5 просрочено»', () => {
    expect([0, 1, 2, 3, 4, 5, 11, 12, 14, 21, 22, 25, 100, 101].map(overdueText)).toEqual([
      '0 просрочено',
      '1 просрочена',
      '2 просрочены',
      '3 просрочены',
      '4 просрочены',
      '5 просрочено',
      '11 просрочено',
      '12 просрочено',
      '14 просрочено',
      '21 просрочена',
      '22 просрочены',
      '25 просрочено',
      '100 просрочено',
      '101 просрочена',
    ])
  })

  it('give the word alone for the label under the number', () => {
    expect([1, 2, 5].map(overdueWord)).toEqual(['просрочена', 'просрочены', 'просрочено'])
  })

  it('say «активная задача», «активные задачи», «активных задач»', () => {
    expect([0, 1, 2, 4, 5, 11, 12, 21, 22, 25].map(activeTasksText)).toEqual([
      '0 активных задач',
      '1 активная задача',
      '2 активные задачи',
      '4 активные задачи',
      '5 активных задач',
      '11 активных задач',
      '12 активных задач',
      '21 активная задача',
      '22 активные задачи',
      '25 активных задач',
    ])
  })
})

describe('placeLabel', () => {
  it('names the department and the office, whichever are set', () => {
    const data = company()
    expect(placeLabel(user(data, 'm1'), data)).toBe('Поддержка · Офис 1')
    expect(placeLabel(user(data, 'm2'), data)).toBe('Поддержка')
    expect(placeLabel(user(data, 'owner'), data)).toBe('Офис 1')
    expect(placeLabel(user(data, 'n1'), data)).toBe('Без отдела')
  })
})

describe('search', () => {
  it('finds cards by the office or the department, in any case and with ё as е', () => {
    const data = company([person('w', { unitId: 'tax', officeId: 'o3' })], {})
    const cards = buildPlaceCards(placesScope(user(data, 'owner'), data).people, data, [], NOW)
    expect(searchCards(cards, 'склад').map((c) => c.key)).toEqual(['tax|o3'])
    expect(searchCards(cards, 'ДИЗАЙН офис').map((c) => c.key)).toEqual(['design|o2'])
    expect(searchCards(cards, 'без офиса').map((c) => c.key)).toEqual(['tax|'])
    expect(searchCards(cards, '  ')).toHaveLength(cards.length)
    expect(searchCards(cards, 'нет такого')).toEqual([])
  })

  it('finds people by name and by role, ё as е, every word of the query', () => {
    const data = company()
    const everyone = placesScope(user(data, 'owner'), data).people
    expect(ids(findPeople(everyone, 'пётр'))).toEqual(['m2'])
    expect(ids(findPeople(everyone, 'ПЕТР ершов'))).toEqual(['m2'])
    expect(ids(findPeople(everyone, 'менеджер')).sort()).toEqual(['e1', 'm3'])
    expect(ids(findPeople(everyone, 'менеджер дизайна'))).toEqual(['e1'])
    expect(ids(findPeople(everyone, 'егорова менеджер'))).toEqual(['m3'])
    expect(findPeople(everyone, '')).toHaveLength(everyone.length)
  })

  it('keeps the order it was given', () => {
    const data = company()
    expect(ids(findPeople([user(data, 'm3'), user(data, 'e1')], 'менеджер'))).toEqual(['m3', 'e1'])
  })
})
