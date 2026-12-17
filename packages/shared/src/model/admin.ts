import { z } from 'zod'
import { ADMIN_RIGHT_KEYS, type AdminRight } from './rights'
import type { UserDto } from './api'
import { TaskVisibilitySetting } from './task-visibility'

/*
 * The «Администрирование» contract (wave C). Session required; the right that allows the call in brackets
 * (rights.ts numbering; the owner and «Администратор» hold every right).
 *
 *   GET    /api/users/:id/rights                              -> PersonRightsDto      (10)
 *   GET    /api/admin/users                                   -> AdminUsersDto        (canSeeAdminSection)
 *   PUT    /api/users/:id/rights     SetPersonRightsInput     -> PersonRightsDto      (10; checkRightsChange)
 *   PUT    /api/units/:id/rights     UnitRightsInput          -> PlaceDto             (10; checkUnitRightsChange)
 *   GET    /api/admin/places                                  -> PlacesDto            (6 or 10)
 *   POST   /api/units                PlaceInput               -> PlaceDto             (6; 409 name_taken)
 *   POST   /api/offices              PlaceInput               -> PlaceDto             (6; 409 name_taken)
 *   PATCH  /api/units/:id            PlaceInput               -> PlaceDto             (6; 409 name_taken)
 *   PATCH  /api/offices/:id          PlaceInput               -> PlaceDto             (6; 409 name_taken)
 *   DELETE /api/units/:id            DeletePlaceInput         -> 204                  (6; 409 confirm_required, details: { people })
 *   DELETE /api/offices/:id          DeletePlaceInput         -> 204                  (6; 409 confirm_required, details: { people })
 *   POST   /api/admin/offices/fill-from-managers              -> FillOfficesResultDto (6)
 *   POST   /api/users/:id/unblock                             -> UserDto              (4; 409 conflict when their manager is blocked)
 *   GET    /api/admin/journal        JournalQuery (query)     -> JournalPageDto       (10)
 *   GET    /api/admin/chats                                   -> AdminGroupDto[]      (8; no messages)
 *   DELETE /api/admin/chats/:id                               -> 204                  (8; deletes a group without reading it)
 *
 * Also answered by right 8: GET /api/chats/deleted and POST /api/chats/:id/restore. A person's department and office:
 * PATCH /api/users/:id (unitId, officeId: right 2 or someone above). Every change lands in the journal.
 */

const Right = z.enum(ADMIN_RIGHT_KEYS)

/** Public directory fields and sign-in readiness; includes disabled accounts, without other people's rights or credentials. */
export interface AdminUsersDto {
  users: { user: UserDto; signInSet: boolean }[]
}

/** true / false: the person's own setting; null: follow the department. Only the rights named here change. */
export const SetPersonRightsInput = z.object({
  rights: z.partialRecord(Right, z.boolean().nullable()),
  taskVisibility: TaskVisibilitySetting.optional(),
}).refine(({ rights, taskVisibility }) => !taskVisibility || rights.see_all_tasks === undefined, {
  path: ['taskVisibility'],
  message: 'Укажите один режим видимости задач',
})
export type SetPersonRightsInput = z.infer<typeof SetPersonRightsInput>

/** The department's rights as a whole (replaces the old set). */
export const UnitRightsInput = z.object({ rights: z.array(Right).max(ADMIN_RIGHT_KEYS.length) })
export type UnitRightsInput = z.infer<typeof UnitRightsInput>

// Characters no name holds: control ones (Postgres refuses NUL outright) and the invisible ones a name cannot be made of alone.
const CONTROL = /[\u0000-\u001F\u007F]/
const INVISIBLE = /[\s­​-‏⁠﻿]/g

export const PlaceName = z
  .string()
  .trim()
  .min(1, 'Укажите название')
  .max(80, 'Название — не длиннее 80 символов')
  .refine((name) => !CONTROL.test(name), 'В названии есть недопустимые символы')
  .refine((name) => name.replace(INVISIBLE, '').length > 0, 'Укажите название')
export const PlaceInput = z.object({ name: PlaceName })
export type PlaceInput = z.infer<typeof PlaceInput>

/** How many active people the person deleting saw in the confirmation; another number → 409 confirm_required. */
export const DeletePlaceInput = z.object({ confirmPeople: z.number().int().min(0) })
export type DeletePlaceInput = z.infer<typeof DeletePlaceInput>

export const JournalQuery = z.object({
  /** Entries older than this id (the previous page's nextBefore). */
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  actorId: z.string().uuid().optional(),
  targetId: z.string().uuid().optional(),
  action: z.string().max(40).optional(),
})
export type JournalQuery = z.infer<typeof JournalQuery>

export interface PersonRightsDto {
  userId: string
  /** «Администратор»: every right; then `personal` is empty. */
  isAdmin: boolean
  /** The person's own settings. */
  personal: Partial<Record<AdminRight, boolean>>
  /** The personal selection when present. Other modes are represented by personal.see_all_tasks. */
  taskVisibility?: TaskVisibilitySetting
  /** Granted to the person's department. */
  fromUnit: AdminRight[]
  /** What the person holds now. */
  effective: AdminRight[]
}

/** A department or an office. */
export interface PlaceDto {
  id: string
  name: string
  sort: number
  /** Active people in it. */
  people: number
  /** Departments only: the rights granted to everyone in it. */
  rights?: AdminRight[]
}

export interface PlacesDto {
  units: PlaceDto[]
  offices: PlaceDto[]
}

/** «Заполнить пустые офисы по руководителям»: one pass, by the managers' offices as they were before it. */
export interface FillOfficesResultDto {
  filled: number
  /** Empty office, and the manager has none either. */
  skippedNoManagerOffice: number
  /** Already had an office (left as it was). */
  alreadySet: number
}

export const JOURNAL_ACTIONS = [
  'user_invited',
  'user_updated',
  'user_blocked',
  'user_unblocked',
  'user_sessions_revoked',
  'invite_reissued',
  'invite_revoked',
  'password_link_issued',
  'password_changed_by_link',
  'rights_changed',
  'admin_changed',
  'unit_rights_changed',
  'unit_created',
  'unit_renamed',
  'unit_deleted',
  'office_created',
  'office_renamed',
  'office_deleted',
  'offices_filled',
  'group_deleted',
  'group_restored',
  'division_created',
  'division_updated',
  'division_archived',
  'division_deleted',
  'office_structure_changed',
  'unit_divisions_changed',
  'unit_heads_changed',
  'ownership_transferred',
] as const
export type JournalAction = (typeof JOURNAL_ACTIONS)[number]

export type JournalTargetKind = 'user' | 'unit' | 'office' | 'division' | 'chat' | 'system'

/**
 * One admin action: who, when, what it was and what it became. `before`/`after` hold only what changed, by action:
 * - user_updated: any of firstName, lastName, jobTitle, managerId+managerName, unitId+unitName, officeId+officeName,
 *   birthDate, workSchedule. birthDate is 'set' or null — whether there is one, never the date: the journal is read by
 *   right 10, the birthday only by right 3 and those above (security review 30.10);
 * - user_invited: after = { login, firstName, lastName, managerName, unitName, officeName, isAdmin };
 * - rights_changed: { rights: RightsMap }; admin_changed: { isAdmin }, and switching it on also lists the personal settings
 *   it cleared (before.rights: RightsMap); unit_rights_changed: { rights: AdminRight[] };
 * - unit_* / office_*: { name }; *_deleted: after = { people } (people left without it);
 * - offices_filled: after = FillOfficesResultDto & { people: { name, officeName }[] } (who got which office);
 *   group_*: { title }; user_blocked / user_unblocked / user_sessions_revoked / invite_reissued / password_link_issued: none;
 * - password_changed_by_link: none; the actor is the person themselves (the basis is «по ссылке»).
 * - invite_revoked: { inviteId, status } (pending -> revoked); no link or delivery claim.
 * - ownership_transferred: { ownerId, ownerName, accounts } with the two role/admin/manager/rights changes.
 * Never a password, hash, token or message text.
 */
export interface JournalEntryDto {
  id: number
  /** ISO. */
  at: string
  actor: { id: string | null; name: string }
  /** Assistant source, for example ChatGPT or Claude; absent/null for web and historical records. */
  via?: string | null
  action: JournalAction
  target: { kind: JournalTargetKind; id: string | null; name: string }
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  /** What allowed it: «право 6», «по структуре» (a manager over their people), «собственник». */
  basis: string
}

export interface JournalPageDto {
  items: JournalEntryDto[]
  /** For the next page (older entries); null at the start of the journal. */
  nextBefore: number | null
}

/** A group as the right 8 sees it: no messages, no member list. */
export interface AdminGroupDto {
  id: string
  title: string
  creatorId: string | null
  members: number
  /** ISO; null for a group that is not deleted. */
  deletedAt: string | null
  createdAt: string
}
