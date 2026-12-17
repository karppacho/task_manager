import { describe, expect, it } from 'vitest'
import type { UserDto, WorkspaceDto } from '@task-manager/shared/model'
import { ApiRequestError } from '../api/http'
import { buildLookup } from '../workspace'
import { chats, createPlace, deletePlace, deletedChats, fillOffices, journal, places, removeChat, renamePlace, restoreChat, seedDemo, setUnitRights, unblock } from './demoStore'

// The demo copy of the company behind «Администрирование»: it answers like the server does, including its refusals.

const person = (id: string, over: Partial<UserDto> = {}): UserDto => ({
  id,
  login: id,
  firstName: id,
  lastName: 'Тестов',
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

const owner = person('owner', { role: 'owner', managerId: null, isAdmin: true, officeId: 'o1', lastName: '' })
const workspace: WorkspaceDto = {
  me: owner,
  users: [
    owner,
    person('a', { managerId: 'owner', unitId: 'u1', officeId: 'o1' }),
    person('b', { managerId: 'a', unitId: 'u1' }), // no office: takes the manager's
    person('c', { managerId: 'b', unitId: 'u2' }), // the manager has none yet: skipped on the first pass
    person('d', { managerId: 'owner', unitId: 'u2', officeId: 'o2', disabled: true }),
  ],
  positions: [], divisions: [],
  units: [
    { id: 'u1', name: 'Дизайн', divisionScope: 'all', divisionIds: [], headUserId: null },
    { id: 'u2', name: 'HR', divisionScope: 'all', divisionIds: [], headUserId: null },
  ],
  offices: [
    { id: 'o1', name: 'Офис А', address: null, divisionIds: [] },
    { id: 'o2', name: 'Склад', address: null, divisionIds: [] },
  ],
  tasks: [],
}

const refusal = async (work: Promise<unknown>) => {
  try {
    await work
  } catch (error) {
    return error as ApiRequestError
  }
  throw new Error('it did not refuse')
}

// One store for the file, like the page has: the tests go in this order.
describe('the demo copy of the company', () => {
  seedDemo(buildLookup(workspace, new Date('2026-10-30T09:00:00Z')), owner)

  it('starts from the directory: departments and offices with the active people in each', async () => {
    const all = await places()
    expect(all.units.map((u) => [u.name, u.people])).toEqual([['Дизайн', 2], ['HR', 1]])
    expect(all.offices.map((o) => [o.name, o.people])).toEqual([['Офис А', 2], ['Склад', 0]])
  })

  it('starts once: a second start changes nothing', async () => {
    seedDemo(buildLookup({ ...workspace, units: [] }, new Date()), owner)
    expect((await places()).units).toHaveLength(2)
  })

  it('has a believable journal of every kind and groups, one of them deleted', async () => {
    const page = await journal({ limit: 100 })
    const kinds = new Set(page.items.map((item) => item.action))
    expect(kinds.size).toBe(17)
    expect(page.items.map((item) => item.id)).toEqual([...page.items.map((item) => item.id)].sort((a, b) => b - a))
    expect((await chats()).length).toBeGreaterThanOrEqual(4)
    expect((await deletedChats()).length).toBe(1)
  })

  it('pages the journal by id, newest first, and filters by kind', async () => {
    const first = await journal({ limit: 5 })
    expect(first.items).toHaveLength(5)
    expect(first.nextBefore).toBe(first.items[4].id)
    const second = await journal({ limit: 5, before: first.nextBefore })
    expect(second.items[0].id).toBeLessThan(first.items[4].id)
    const rights = await journal({ action: 'rights_changed', limit: 50 })
    expect(rights.items.length).toBeGreaterThan(0)
    expect(rights.items.every((item) => item.action === 'rights_changed')).toBe(true)
    expect((await journal({ limit: 1000 })).nextBefore).toBeNull()
  })

  it('refuses a name in use whatever its case and spaces (409 name_taken), and adds a new one at the end', async () => {
    expect((await refusal(createPlace('unit', ' hr '))).code).toBe('name_taken')
    expect((await refusal(renamePlace('office', 'o2', 'ОФИС А'))).code).toBe('name_taken')
    const created = await createPlace('office', 'Новый склад')
    expect(created).toMatchObject({ name: 'Новый склад', people: 0, sort: 30 })
    expect((await places()).offices.at(-1)?.name).toBe('Новый склад')
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'office_created', basis: 'собственник', after: { name: 'Новый склад' } })
  })

  it('renames, and writes nothing for the same name', async () => {
    const before = (await journal({ limit: 1000 })).items.length
    await renamePlace('office', 'o2', 'Склад')
    expect((await journal({ limit: 1000 })).items).toHaveLength(before)
    await renamePlace('office', 'o2', 'Склад №1')
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'office_renamed', before: { name: 'Склад' }, after: { name: 'Склад №1' } })
  })

  it('deletes only with the right number of people (409 confirm_required, with the real one)', async () => {
    const asked = await refusal(deletePlace('unit', 'u1', 5))
    expect(asked.code).toBe('confirm_required')
    expect(asked.body.details).toEqual({ people: 2 })
    await deletePlace('unit', 'u1', 2)
    expect((await places()).units.map((u) => u.name)).toEqual(['HR'])
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'unit_deleted', after: { people: 2 } })
    expect((await refusal(deletePlace('unit', 'u1', 0))).code).toBe('not_found')
  })

  it('sets the rights of a department, and writes only a real change', async () => {
    const before = (await journal({ limit: 1000 })).items.length
    expect((await setUnitRights('u2', ['invite', 'edit_profile'])).rights).toEqual(['invite', 'edit_profile'])
    await setUnitRights('u2', ['invite', 'edit_profile'])
    expect((await journal({ limit: 1000 })).items).toHaveLength(before + 1)
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'unit_rights_changed', before: { rights: ['invite', 'set_structure', 'edit_profile'] }, after: { rights: ['invite', 'edit_profile'] } })
  })

  it('fills the empty offices by the managers’ offices in one pass, and a second press has nothing to do', async () => {
    const first = await fillOffices()
    // b takes a's office (Lenina); c waits: b had none when the button was pressed. d is disabled and left alone.
    expect(first).toEqual({ filled: 1, skippedNoManagerOffice: 1, alreadySet: 2 })
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'offices_filled', after: { filled: 1, people: [{ name: 'b Тестов', officeName: 'Офис А' }] } })
    const second = await fillOffices()
    expect(second).toEqual({ filled: 1, skippedNoManagerOffice: 0, alreadySet: 3 })
    expect(await fillOffices()).toEqual({ filled: 0, skippedNoManagerOffice: 0, alreadySet: 4 })
    expect((await places()).offices[0].people).toBe(4)
  })

  it('deletes a group without reading it, and brings it back', async () => {
    const live = (await chats()).filter((group) => group.deletedAt === null)
    await removeChat(live[0].id)
    expect((await deletedChats()).map((group) => group.id)).toContain(live[0].id)
    expect((await refusal(removeChat(live[0].id))).code).toBe('not_found')
    await restoreChat(live[0].id)
    expect((await deletedChats()).map((group) => group.id)).not.toContain(live[0].id)
    expect((await journal({ limit: 2 })).items.map((item) => item.action)).toEqual(['group_restored', 'group_deleted'])
  })

  it('returns an account: written down only for someone who was disabled', async () => {
    const before = (await journal({ limit: 1000 })).items.length
    expect((await unblock('a')).disabled).toBe(false)
    expect((await journal({ limit: 1000 })).items).toHaveLength(before)
    expect((await unblock('d')).disabled).toBe(false)
    expect((await journal({ limit: 1 })).items[0]).toMatchObject({ action: 'user_unblocked', target: { name: 'd Тестов' } })
    expect((await refusal(unblock('nobody'))).code).toBe('not_found')
  })
})
