import {
  ADMIN_RIGHTS,
  type AdminGroupDto,
  type AdminRight,
  type FillOfficesResultDto,
  type JournalAction,
  type JournalEntryDto,
  type JournalPageDto,
  type JournalTargetKind,
  type PlaceDto,
  type PlacesDto,
  type UserDto,
} from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import { fullName, type Lookup } from '../workspace'
import { changeMockWorkspace } from '../api/mock'

// The demo build (VITE_DEMO=1) has no server: «Администрирование» works on this copy of the company, kept in memory. It starts from
// the people, departments and offices of the demo directory with a believable journal and a few groups; changes live until the page
// is reloaded, nothing is sent anywhere. Places share the demo workspace so structure editors see the same rows. The employee card asks
// the server even in the demo, so the rights of a person have no copy here.

type PlaceKind = 'unit' | 'office'

interface DemoStore {
  actor: { id: string; name: string; owner: boolean }
  lookup: Lookup
  units: PlaceDto[]
  offices: PlaceDto[]
  groups: AdminGroupDto[]
  /** Newest first. */
  journal: JournalEntryDto[]
  nextId: number
  /** Offices given by «Заполнить пустые офисы» in this session: who has which now. */
  filled: Map<string, string>
}

let store: DemoStore | null = null

const delay = <T>(value: T): Promise<T> => Promise.resolve(structuredClone(value))
const minutes = (n: number) => new Date(Date.now() - n * 60_000).toISOString()
const NAMELESS = 'Сотрудник'

function current(): DemoStore {
  if (!store) throw new Error('The demo admin data was not started')
  return store
}

const nameKey = (name: string) => name.trim().toLowerCase()

function activeIn(lookup: Lookup, field: 'unitId' | 'officeId', id: string): number {
  return [...lookup.users.values()].filter((user) => !user.disabled && user[field] === id).length
}

/** Starts the demo copy from the directory once per page load; a second call changes nothing. */
export function seedDemo(lookup: Lookup, viewer: UserDto): void {
  if (store) return
  const asPlaces = (field: 'unitId' | 'officeId', items: ReadonlyMap<string, { id: string; name: string }>): PlaceDto[] =>
    [...items.values()].map((item, index) => ({ id: item.id, name: item.name, sort: (index + 1) * 10, people: activeIn(lookup, field, item.id) }))
  const units = asPlaces('unitId', lookup.units)
  // HR hands out the rights of a recruiter, the operations department can see everything: believable, and the checkboxes have something to show.
  for (const unit of units) {
    if (unit.name === 'HR') unit.rights = ['invite', 'set_structure', 'edit_profile']
    else if (unit.name === 'Операционное управление') unit.rights = ['see_all_tasks', 'see_pulse']
    else unit.rights = []
  }
  store = {
    actor: { id: viewer.id, name: fullName(viewer) || NAMELESS, owner: viewer.role === 'owner' },
    lookup,
    units,
    offices: asPlaces('officeId', lookup.offices),
    groups: [],
    journal: [],
    nextId: 1,
    filled: new Map(),
  }
  seedGroups(store)
  seedJournal(store)
}

// ---------- the starting data ----------

function seedGroups(s: DemoStore): void {
  const people = [...s.lookup.users.values()].filter((user) => user.role !== 'owner' && !user.disabled)
  const maker = (index: number) => people[index % Math.max(people.length, 1)]?.id ?? s.actor.id
  const group = (id: string, title: string, creator: number, members: number, daysAgo: number, deletedDaysAgo: number | null): AdminGroupDto => ({
    id,
    title,
    creatorId: maker(creator),
    members,
    createdAt: minutes(daysAgo * 1440),
    deletedAt: deletedDaysAgo === null ? null : minutes(deletedDaysAgo * 1440),
  })
  s.groups = [
    group('g1', 'Планёрка дизайна', 0, 6, 40, null),
    group('g2', 'Служба поддержки: обратная связь', 1, 9, 31, null),
    group('g3', 'Маркетинг и сайт', 3, 4, 20, null),
    group('g4', 'Субботние выходы', 4, 12, 12, null),
    group('g5', 'Старый чат по закупкам', 2, 3, 90, 5),
  ]
}

function seedJournal(s: DemoStore): void {
  const people = [...s.lookup.users.values()].filter((user) => user.role !== 'owner' && !user.disabled)
  const person = (index: number) => people[index % Math.max(people.length, 1)]
  const nameOf = (index: number) => (person(index) ? fullName(person(index)) : NAMELESS)
  const unitName = (index: number) => s.units[index % Math.max(s.units.length, 1)]?.name ?? 'Дизайн'
  const officeName = (index: number) => s.offices[index % Math.max(s.offices.length, 1)]?.name ?? 'Склад'
  const owner = { id: s.actor.id, name: s.actor.name }
  const hr = { id: person(5)?.id ?? 'hr', name: nameOf(5) }
  const user = (index: number) => ({ kind: 'user' as JournalTargetKind, id: person(index)?.id ?? null, name: nameOf(index) })
  const place = (kind: 'unit' | 'office', name: string) => ({ kind, id: null, name })
  const hrUnit = s.units.find((unit) => unit.name === 'HR')
  const schedule = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', format: 'office' }

  type Seed = [ago: number, actor: { id: string | null; name: string }, action: JournalAction, target: JournalEntryDto['target'], before: JournalEntryDto['before'], after: JournalEntryDto['after'], basis: string]
  const seeds: Seed[] = [
    [12, hr, 'user_updated', user(2), { unitName: unitName(0), officeName: null, officeId: null }, { unitName: unitName(1), officeName: officeName(1), officeId: 'o' }, 'право 2'],
    [47, owner, 'rights_changed', user(0), { rights: { edit_profile: true } }, { rights: { edit_profile: false, set_hot: true } }, 'собственник'],
    [130, owner, 'offices_filled', { kind: 'system', id: null, name: 'Офисы' }, null, { filled: 2, skippedNoManagerOffice: 1, alreadySet: 5, people: [{ name: nameOf(1), officeName: officeName(0) }, { name: nameOf(2), officeName: officeName(1) }] }, 'собственник'],
    [300, hr, 'user_invited', { kind: 'user', id: null, name: 'Екатерина Демо-25' }, null, { login: 'member25', firstName: 'Екатерина', lastName: 'Демо-25', managerName: nameOf(0), unitName: unitName(0), officeName: officeName(0), isAdmin: false }, 'право 1'],
    [1500, owner, 'admin_changed', user(1), { isAdmin: false, rights: { invite: true, block: false } }, { isAdmin: true }, 'собственник'],
    [1560, owner, 'unit_rights_changed', { kind: 'unit', id: hrUnit?.id ?? null, name: 'HR' }, { rights: ['invite'] }, { rights: ['invite', 'set_structure', 'edit_profile'] }, 'собственник'],
    [2900, owner, 'unit_renamed', place('unit', unitName(3)), { name: 'Техотдел' }, { name: unitName(3) }, 'собственник'],
    [3000, owner, 'office_created', place('office', officeName(2)), null, { name: officeName(2) }, 'собственник'],
    [4300, hr, 'user_updated', user(3), { firstName: 'Дима', birthDate: null, workSchedule: null }, { firstName: 'Дмитрий', birthDate: 'set', workSchedule: schedule }, 'право 3'],
    [4400, owner, 'user_blocked', { kind: 'user', id: null, name: 'Иван Демо-26' }, null, null, 'собственник'],
    [4450, owner, 'user_unblocked', { kind: 'user', id: null, name: 'Иван Демо-26' }, null, null, 'собственник'],
    [5800, owner, 'invite_reissued', user(3), null, null, 'собственник'],
    [7200, owner, 'group_deleted', { kind: 'chat', id: 'g5', name: 'Старый чат по закупкам' }, { title: 'Старый чат по закупкам' }, null, 'собственник'],
    [7300, owner, 'group_restored', { kind: 'chat', id: 'g1', name: 'Планёрка дизайна' }, null, { title: 'Планёрка дизайна' }, 'собственник'],
    [8600, owner, 'office_deleted', place('office', 'Офис В'), { name: 'Офис В' }, { people: 3, disabledPeople: 1 }, 'собственник'],
    [8700, owner, 'unit_created', place('unit', unitName(8)), null, { name: unitName(8) }, 'собственник'],
    [10100, hr, 'user_updated', user(4), { managerName: nameOf(0), managerId: 'm' }, { managerName: nameOf(1), managerId: 'n' }, 'по структуре, право 2'],
    [11500, owner, 'unit_deleted', place('unit', 'Логистика'), { name: 'Логистика' }, { people: 0 }, 'собственник'],
    [12900, hr, 'user_updated', user(1), { jobTitle: 'Менеджер' }, { jobTitle: 'Старший менеджер' }, 'право 3'],
    [14400, owner, 'rights_changed', user(2), { rights: {} }, { rights: { invite: true, see_pulse: true } }, 'собственник'],
    [15800, hr, 'user_updated', user(4), { officeName: null, officeId: null }, { officeName: officeName(0), officeId: 'o' }, 'право 2'],
    [17300, owner, 'office_renamed', place('office', officeName(1)), { name: 'Офис №2' }, { name: officeName(1) }, 'собственник'],
    [18700, hr, 'user_invited', { kind: 'user', id: null, name: 'Андрей Волков' }, null, { login: 'volkov', firstName: 'Андрей', lastName: 'Волков', managerName: nameOf(1), unitName: unitName(1), officeName: null, isAdmin: false }, 'право 1'],
    [20100, owner, 'rights_changed', user(0), { rights: { block: true } }, { rights: {} }, 'собственник'],
    [21600, hr, 'user_updated', user(2), { lastName: 'Демо-27' }, { lastName: 'Демо-02' }, 'право 3'],
  ]
  s.journal = seeds.map(([ago, actor, action, target, before, after, basis], index) => ({
    id: seeds.length - index,
    at: minutes(ago),
    actor,
    action,
    target,
    before,
    after,
    basis,
  }))
  s.nextId = seeds.length + 1
}

// ---------- the journal ----------

/** A new entry at the head of the journal; the basis is the owner’s word or the number of the right that allowed the action. */
function record(action: JournalAction, target: JournalEntryDto['target'], before: JournalEntryDto['before'], after: JournalEntryDto['after'], right: AdminRight): void {
  const s = current()
  const number = ADMIN_RIGHTS.find((info) => info.key === right)!.number
  s.journal.unshift({
    id: s.nextId++,
    at: new Date().toISOString(),
    actor: { id: s.actor.id, name: s.actor.name },
    action,
    target,
    before,
    after,
    basis: s.actor.owner ? 'собственник' : `право ${number}`,
  })
}

export function journal(filter: { before?: number | null; limit?: number; actorId?: string; targetId?: string; action?: string }): Promise<JournalPageDto> {
  const limit = filter.limit ?? 50
  const matches = current().journal.filter(
    (item) =>
      (!filter.before || item.id < filter.before) &&
      (!filter.actorId || item.actor.id === filter.actorId) &&
      (!filter.targetId || item.target.id === filter.targetId) &&
      (!filter.action || item.action === filter.action),
  )
  const items = matches.slice(0, limit)
  return delay({ items, nextBefore: matches.length > limit ? (items[items.length - 1]?.id ?? null) : null })
}

// ---------- departments and offices ----------

const listOf = (kind: PlaceKind) => (kind === 'unit' ? current().units : current().offices)

const nameTaken = () => new ApiRequestError(409, { error: 'name_taken', message: 'Такое название уже есть' })
const notFound = () => new ApiRequestError(404, { error: 'not_found', message: 'Не найдено' })

export function places(): Promise<PlacesDto> {
  const s = current()
  return delay({ units: s.units, offices: s.offices })
}

export function createPlace(kind: PlaceKind, name: string): Promise<PlaceDto> {
  const list = listOf(kind)
  if (list.some((place) => nameKey(place.name) === nameKey(name))) return Promise.reject(nameTaken())
  const created: PlaceDto = { id: crypto.randomUUID(), name, sort: Math.max(0, ...list.map((place) => place.sort)) + 10, people: 0, ...(kind === 'unit' ? { rights: [] } : {}) }
  list.push(created)
  changeMockWorkspace(state => {
    if (kind === 'unit') state.units.push({ id: created.id, name, divisionScope: 'all', divisionIds: [], headUserId: null })
    else state.offices.push({ id: created.id, name, address: null, divisionIds: [] })
  })
  record(kind === 'unit' ? 'unit_created' : 'office_created', { kind, id: created.id, name }, null, { name }, 'manage_units')
  return delay(created)
}

export function renamePlace(kind: PlaceKind, id: string, name: string): Promise<PlaceDto> {
  const list = listOf(kind)
  const place = list.find((item) => item.id === id)
  if (!place) return Promise.reject(notFound())
  if (list.some((item) => item.id !== id && nameKey(item.name) === nameKey(name))) return Promise.reject(nameTaken())
  if (place.name !== name) {
    record(kind === 'unit' ? 'unit_renamed' : 'office_renamed', { kind, id, name }, { name: place.name }, { name }, 'manage_units')
    place.name = name
    changeMockWorkspace(state => {
      const item = (kind === 'unit' ? state.units : state.offices).find(item => item.id === id)
      if (item) item.name = name
    })
  }
  return delay(place)
}

export function deletePlace(kind: PlaceKind, id: string, confirmPeople: number): Promise<void> {
  const list = listOf(kind)
  const place = list.find((item) => item.id === id)
  if (!place) return Promise.reject(notFound())
  if (place.people !== confirmPeople) {
    return Promise.reject(
      new ApiRequestError(409, {
        error: 'confirm_required',
        message: `Число сотрудников изменилось: сейчас их ${place.people}. Подтвердите удаление ещё раз`,
        details: { people: place.people },
      }),
    )
  }
  list.splice(list.indexOf(place), 1)
  changeMockWorkspace(state => {
    if (kind === 'unit') {
      state.units = state.units.filter(item => item.id !== id)
      for (const person of state.users) {
        if (person.unitId === id) person.unitId = null
        person.headedUnitIds = person.headedUnitIds.filter(value => value !== id)
      }
    } else {
      state.offices = state.offices.filter(item => item.id !== id)
      for (const person of state.users) if (person.officeId === id) person.officeId = null
      for (const division of state.divisions) division.officeIds = division.officeIds.filter(value => value !== id)
    }
  })
  record(kind === 'unit' ? 'unit_deleted' : 'office_deleted', { kind, id, name: place.name }, { name: place.name }, { people: place.people }, 'manage_units')
  return delay(undefined)
}

export function setUnitRights(id: string, rights: readonly AdminRight[]): Promise<PlaceDto> {
  const unit = current().units.find((item) => item.id === id)
  if (!unit) return Promise.reject(notFound())
  const before = unit.rights ?? []
  if (before.join() !== rights.join()) {
    record('unit_rights_changed', { kind: 'unit', id, name: unit.name }, { rights: before }, { rights: [...rights] }, 'grant_rights')
    unit.rights = [...rights]
  }
  return delay(unit)
}

/** One pass by the managers’ offices as they are now; the people filled get their office in the counts too. */
export function fillOffices(): Promise<FillOfficesResultDto> {
  const s = current()
  const result: FillOfficesResultDto = { filled: 0, skippedNoManagerOffice: 0, alreadySet: 0 }
  const officeOf = (user: UserDto) => s.filled.get(user.id) ?? user.officeId
  const got: { name: string; officeName: string; officeId: string }[] = []
  const before = new Map([...s.lookup.users.values()].map((user) => [user.id, officeOf(user)]))
  for (const user of s.lookup.users.values()) {
    if (user.disabled) continue
    if (before.get(user.id)) {
      result.alreadySet += 1
      continue
    }
    const managerOffice = (user.managerId ? before.get(user.managerId) : null) ?? null
    const office = s.offices.find((item) => item.id === managerOffice)
    if (!office) {
      result.skippedNoManagerOffice += 1
      continue
    }
    result.filled += 1
    got.push({ name: fullName(user), officeName: office.name, officeId: office.id })
    s.filled.set(user.id, office.id)
  }
  for (const item of got) {
    const office = s.offices.find((place) => place.id === item.officeId)
    if (office) office.people += 1
  }
  if (result.filled > 0) {
    record('offices_filled', { kind: 'system', id: null, name: 'Офисы' }, null, { ...result, people: got.map(({ name, officeName }) => ({ name, officeName })) }, 'manage_units')
  }
  return delay(result)
}

// ---------- accounts and groups ----------

export function unblock(userId: string): Promise<UserDto> {
  const user = current().lookup.users.get(userId)
  if (!user) return Promise.reject(notFound())
  if (user.disabled) record('user_unblocked', { kind: 'user', id: user.id, name: fullName(user) }, null, null, 'block')
  return delay({ ...user, disabled: false })
}

export function chats(): Promise<AdminGroupDto[]> {
  return delay(current().groups)
}

export function deletedChats(): Promise<AdminGroupDto[]> {
  return delay(current().groups.filter((group) => group.deletedAt !== null))
}

export function removeChat(id: string): Promise<void> {
  const group = current().groups.find((item) => item.id === id && item.deletedAt === null)
  if (!group) return Promise.reject(notFound())
  group.deletedAt = new Date().toISOString()
  record('group_deleted', { kind: 'chat', id, name: group.title }, { title: group.title }, null, 'manage_groups')
  return delay(undefined)
}

export function restoreChat(id: string): Promise<void> {
  const group = current().groups.find((item) => item.id === id && item.deletedAt !== null)
  if (!group) return Promise.reject(notFound())
  group.deletedAt = null
  record('group_restored', { kind: 'chat', id, name: group.title }, null, { title: group.title }, 'manage_groups')
  return delay(undefined)
}
