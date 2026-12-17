import type {
  AdminGroupDto,
  FillOfficesResultDto,
  JournalPageDto,
  PersonRightsDto,
  PlaceDto,
  PlacesDto,
  SetPersonRightsInput,
  UnitRightsInput,
  UserDto,
} from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'
import { groupChatApi } from '../api/server'
import type { Lookup } from '../workspace'
import * as demo from './demoStore'
import type { PlaceKind } from './places'

// The routes of «Администрирование» (packages/shared/src/model/admin.ts) one method each. In the demo build the same methods work on
// a copy of the company in memory (demoStore.ts) and nothing is sent. The employee card asks the server even in the demo, so the
// rights of a person (its block) have no demo copy.

const seg = encodeURIComponent
const root = (kind: PlaceKind) => (kind === 'unit' ? '/units' : '/offices')

export interface JournalFilter {
  /** The previous page’s nextBefore. */
  before?: number | null
  limit?: number
  actorId?: string
  targetId?: string
  /** One kind of entry; empty = all. */
  action?: string
}

/** GET /admin/journal with the filters that are set. */
export function journalPath(filter: JournalFilter): string {
  const query = new URLSearchParams()
  if (filter.before) query.set('before', String(filter.before))
  if (filter.limit) query.set('limit', String(filter.limit))
  if (filter.actorId) query.set('actorId', filter.actorId)
  if (filter.targetId) query.set('targetId', filter.targetId)
  if (filter.action) query.set('action', filter.action)
  const qs = query.toString()
  return `/admin/journal${qs ? `?${qs}` : ''}`
}

export const adminApi = {
  // Rights (right 10)
  personRights: (userId: string) => request<PersonRightsDto>('GET', `/users/${seg(userId)}/rights`),
  setPersonRights: (userId: string, input: SetPersonRightsInput) => request<PersonRightsDto>('PUT', `/users/${seg(userId)}/rights`, input),
  setUnitRights: (unitId: string, input: UnitRightsInput): Promise<PlaceDto> =>
    DEMO ? demo.setUnitRights(unitId, input.rights) : request<PlaceDto>('PUT', `/units/${seg(unitId)}/rights`, input),

  // Departments and offices (right 6; the list — 6 or 10)
  places: (): Promise<PlacesDto> => (DEMO ? demo.places() : request<PlacesDto>('GET', '/admin/places')),
  createPlace: (kind: PlaceKind, name: string): Promise<PlaceDto> =>
    DEMO ? demo.createPlace(kind, name) : request<PlaceDto>('POST', root(kind), { name }),
  renamePlace: (kind: PlaceKind, id: string, name: string): Promise<PlaceDto> =>
    DEMO ? demo.renamePlace(kind, id, name) : request<PlaceDto>('PATCH', `${root(kind)}/${seg(id)}`, { name }),
  /** `confirmPeople`: the number of active people the person saw in the confirmation; another one → 409 confirm_required. */
  deletePlace: (kind: PlaceKind, id: string, confirmPeople: number): Promise<void> =>
    DEMO ? demo.deletePlace(kind, id, confirmPeople) : request<void>('DELETE', `${root(kind)}/${seg(id)}`, { confirmPeople }),
  fillOffices: (): Promise<FillOfficesResultDto> =>
    DEMO ? demo.fillOffices() : request<FillOfficesResultDto>('POST', '/admin/offices/fill-from-managers'),

  // Accounts (right 4)
  unblock: (userId: string): Promise<UserDto> => (DEMO ? demo.unblock(userId) : request<UserDto>('POST', `/users/${seg(userId)}/unblock`)),

  // The journal (right 10)
  journal: (filter: JournalFilter = {}): Promise<JournalPageDto> => (DEMO ? demo.journal(filter) : request<JournalPageDto>('GET', journalPath(filter))),

  // Others’ groups (right 8): no messages, no member list. Deleted groups and the restore are the chats’ own routes.
  chats: (): Promise<AdminGroupDto[]> => (DEMO ? demo.chats() : request<AdminGroupDto[]>('GET', '/admin/chats')),
  removeChat: (chatId: string): Promise<void> => (DEMO ? demo.removeChat(chatId) : request<void>('DELETE', `/admin/chats/${seg(chatId)}`)),
  deletedChats: async (): Promise<AdminGroupDto[]> => {
    if (DEMO) return demo.deletedChats()
    const chats = await groupChatApi.deleted()
    return chats.map((chat) => ({
      id: chat.id,
      title: chat.title ?? '',
      creatorId: chat.createdBy,
      members: chat.memberIds.length,
      deletedAt: chat.deletedAt,
      createdAt: chat.createdAt,
    }))
  },
  restoreChat: async (chatId: string): Promise<void> => {
    if (DEMO) return demo.restoreChat(chatId)
    await groupChatApi.restore(chatId)
  },
}

/** Starts the demo copy of the company (once per page load); nothing outside the demo build. */
export function seedAdminDemo(lookup: Lookup, viewer: UserDto): void {
  if (DEMO) demo.seedDemo(lookup, viewer)
}
