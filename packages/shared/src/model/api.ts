import { z } from 'zod'
import { NOTIFICATION_KINDS, PUSH_MODES, type NotificationKind, type PushMode } from './notifications'
import { BASICS_STEP_IDS, ONBOARDING_ACTIONS, type BasicsStepId, type OnboardingStatus } from './onboarding'
import type { AllowedActions } from './policy'
import type { LoadLevel } from './pulse'
import type { AdminRight } from './rights'
import type { TaskVisibilityScope } from './task-visibility'
import type { DepartmentDto, DivisionDto, EmployeeDivisionScope, OfficeDto } from './company-structure'
import { employeeDivisionFields, validEmployeeDivisionFields } from './company-structure'
import { ChecklistText, DateString } from './schemas'
import { PRIORITIES, TASK_STATUSES, type Role, type Task } from './types'
import { CalendarDay } from './period-selection'
import { EMPLOYEE_TASK_STATES, type EmployeeTasksModel } from './employee-tasks'

/**
 * POST /api/employee-tasks/read: one batch of viewer-visible execution summaries.
 * Omitted employeeIds means every directory user, including disabled users; an unknown ID
 * rejects the whole batch with 404. Team covers that slice; personal always covers the viewer
 * globally. No workspace done-history window applies. Task IDs can use existing /tasks/by-ids.
 */
export const EmployeeTasksReadInput = z.object({
  employeeIds: z.array(z.string().uuid().transform((id) => id.toLowerCase())).max(1000).optional(),
  state: z.enum(EMPLOYEE_TASK_STATES).default('active'),
}).strict()
export type EmployeeTasksReadInput = z.infer<typeof EmployeeTasksReadInput>

/** Public current-week rating projection; null means no ranked row, never an invented place. */
export interface EmployeeWeeklyRating { score: number; place: number }
export interface EmployeeTasksReadResponse extends Omit<EmployeeTasksModel, 'employees'> {
  employees: (EmployeeTasksModel['employees'][number] & { weeklyRating: EmployeeWeeklyRating | null })[]
}

/*
 * HTTP contract between apps/web and apps/server. All routes are under /api, JSON in and out.
 * Auth is a session cookie (httpOnly, SameSite=Lax) set by /auth/verify and /invites/:token/accept.
 *
 * Auth & invites (public unless noted)
 *   POST /api/auth/login            LoginInput            -> LoginResponse      (step 1: password)
 *   POST /api/auth/verify           VerifyInput           -> MeResponse + cookie (step 2: TOTP or recovery code)
 *   POST /api/auth/logout           (session)             -> 204, clears cookie
 *   POST /api/auth/logout-all       (session)             -> 204, ends every session of the user
 *   GET  /api/auth/me               (session)             -> MeResponse | 401
 *   GET  /api/invites/:token                              -> InviteInfo        (creates the TOTP secret on first open)
 *   POST /api/invites/:token/accept AcceptInviteInput     -> AcceptInviteResponse + cookie
 *   GET  /api/auth/password/:token                        -> PasswordLinkInfo  (the link of «Новый пароль»: name and login, no secret)
 *   POST /api/auth/password/:token  ChangePasswordInput   -> MeResponse + cookie (new password + the code from the app or a recovery
 *                                                             code; 400 weak_password / invalid_code, 429 throttled, 410 gone; the
 *                                                             fifth wrong code burns the link; every other sign-in is closed)
 *
 * People (session; access rules; admin rights — rights.ts, the «Администрирование» routes — admin.ts)
 *   GET  /api/directory                                    -> DirectoryResponse
 *   GET  /api/users/:id                                    -> EmployeeCardDto
 *   POST /api/users/:id/revoke-sessions                   -> 204 (actual owner/admin, another user; web sessions and push only)
 *   POST /api/admin/ownership/preview PreviewOwnershipInput -> OwnershipPreviewDto (actual owner, current web session)
 *   POST /api/admin/ownership/confirm ConfirmOwnershipInput -> 204 (same preview/session, current second factor)
 *   POST /api/users                 CreateUserInput        -> CreateUserResponse (right 1 or active reports; any manager —
 *                                                             right 2, else the new person goes under the inviter;
 *                                                             isAdmin — owner only)
 *   PATCH /api/users/me             UpdateMyContactsInput  -> UserDto            (own phone and e-mail)
 *   PATCH /api/users/:id            UpdateUserInput        -> UserDto            (names, job title, birthday, schedule:
 *                                                             right 3 or someone above; manager, unit, office: right 2
 *                                                             or someone above, a manager only inside their branch;
 *                                                             isAdmin: owner only; the last admin stays)
 *   POST /api/users/:id/invite                             -> InviteLinkResponse (resets password + 2FA: right 10 for an
 *                                                             account in use, right 1 before the first sign-in)
 *   POST /api/users/:id/password-link                      -> InviteLinkResponse (a link for a new password, /password/<token>:
 *                                                             administrators and the owner; 409 for an account without a password
 *                                                             and a code from the app)
 *   POST /api/users/:id/disable                            -> UserDto            (right 4; not while they have active
 *                                                             reports; ends sessions and AI connections)
 *
 * Tasks (session; visibility and permissions from policy.ts)
 *   GET  /api/workspace                                    -> WorkspaceDto       (tasks the viewer can see)
 *   POST /api/tasks/by-ids          TasksByIdsInput        -> TasksResponse      (the visible ones of these ids, each with its family:
 *                                                             its top-level task and every subtask of it the viewer sees)
 *   GET  /api/tasks/archive         TaskArchiveQuery       -> TaskArchivePage    (done top-level tasks, newest first, each with its
 *                                                             visible subtasks; the next page from `next`)
 *   GET  /api/tasks/:id                                    -> TaskDetailsDto
 *   POST /api/tasks/:id/removal-preview                    -> TaskRemovalPreviewDto (author only; exact descendants, including done)
 *   DELETE /api/tasks/:id          ConfirmTaskRemovalInput -> TaskRemovalReceiptDto (author only; bound preview, atomic permanent removal)
 *   POST /api/tasks                 CreateTaskInput        -> Task               (parentId set = subtask; checklist = its first items;
 *                                                             subtasks = up to 20 subtasks made with it, all or nothing:
 *                                                             a refused row is the same error with «Подзадача N: …»)
 *   PATCH /api/tasks/:id            UpdateTaskInput        -> Task
 *   POST /api/tasks/:id/responsibles AddTaskResponsiblesInput -> Task
 *   POST /api/tasks/:id/responsibles/replace ReplaceTaskResponsibleInput -> Task
 *   POST /api/tasks/:id/responsibles/remove RemoveTaskResponsiblesInput -> Task
 *   POST /api/tasks/:id/transition  TransitionInput        -> Task
 *   POST /api/tasks/:id/review      ReviewTaskResultInput  -> Task (actual author or owner; ID-bound decision)
 *   PUT  /api/tasks/:id/coexecutors CoexecutorsInput       -> Task
 *   PUT  /api/tasks/:id/observers   ObserversInput         -> Task
 *   POST /api/tasks/:id/checklist   ChecklistItemInput     -> ChecklistItemDto
 *   PATCH /api/checklist/:id        ChecklistItemPatch     -> ChecklistItemDto
 *   DELETE /api/checklist/:id                              -> 204
 *   POST /api/tasks/:id/due-requests DueChangeRequestInput -> DueRequestDto
 *   POST /api/due-requests/:id/decide DecideDueRequestInput -> TaskDetailsDto
 *   POST /api/tasks/:id/seen                               -> 204                (the responsible opened it; first time wins)
 *   POST /api/tasks/:id/decline     DeclineTaskInput       -> Task               (the responsible, with a reason)
 *
 * Errors: non-2xx responses carry ApiError. Status codes: 400 validation / policy input problems,
 * 401 no or expired session, 403 forbidden, 404 not found (also for tasks the viewer cannot see),
 * 409 conflicts (hot_limit, pending due request), 410 used/expired invite, 429 throttled.
 * Completing a task with open subtasks: 400 subtasks_open until the author or the owner repeats the
 * transition with withSubtasks (then every open subtask is completed and the checklists are ticked);
 * 400 subtask_document_required when a subtask that needs a document has none.
 * Required results use transition.resultComment (trimmed, at least 10 characters); generic task PATCH cannot write a result.
 * A child requiring its own result must be completed separately, even with withSubtasks.
 */

export const API_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'validation',
  'invalid_credentials',
  'invalid_code',
  'challenge_expired',
  'throttled',
  'invite_invalid',
  'weak_password',
  'last_admin',
  'login_taken',
  /** Only admins and people with active reports may invite. */
  'cannot_invite',
  /** The new manager is the person or someone below them. */
  'manager_cycle',
  /** The person still has active reports (disable, …). */
  'has_subordinates',
  'invalid_transition',
  'document_required',
  'result_required',
  'comment_required',
  /** Completing a task whose subtasks are not all closed (see ApiError.subtasks). */
  'subtasks_open',
  /** Completing with subtasks, some of which need a document and have no file. */
  'subtask_document_required',
  'subtask_result_required',
  'hot_limit',
  'due_request_pending',
  'conflict',
  /** A department or an office with this name exists already (names compare without case). */
  'name_taken',
  'division_archived',
  'division_in_use',
  'unit_head_active',
  'unit_head_inactive',
  'unit_head_conflict',
  'head_plan_conflict',
  'stale_preview',
  'actor_changed',
  'foreign_subtasks',
  /** Deleting a department or an office: the number of people in it changed since the confirmation (details: { people }). */
  'confirm_required',
  /** An outside service did not answer (Telegram); the message says which and that it is worth trying later. */
  'unavailable',
  'internal',
] as const
export type ApiErrorCode = (typeof API_ERROR_CODES)[number]

export interface ApiError {
  error: ApiErrorCode
  message?: string
  /** zod issues for `validation`, password problems for `weak_password`. */
  details?: unknown
  /** For `throttled`. */
  retryAfterMs?: number
  /** For `hot_limit`: the responsible's other hot task. */
  conflictingTaskId?: string
  /** For `hot_limit`, when the viewer may see that task: its title, for «Снять флаг с «…»». */
  conflictingTaskTitle?: string
  /** The conflicting task is visible through a personal selection only. */
  conflictingTaskReadOnly?: true
  /** For a visible hot holder, only when the viewer may take its flag (including a manager of the whole team). */
  conflictingTaskCanReplace?: true
  /** For `hot_limit`: that task's author — the one to ask (POST /tasks/:id/hot-request) when it is someone else. */
  conflictingTaskAuthorId?: string
  /** For subtask completion refusals: the open children, or those missing their required document/result. */
  subtasks?: SubtaskRefDto[]
}

/** A subtask named in a refusal to complete its parent. */
export interface SubtaskRefDto {
  id: string
  title: string
  /** «Имя Фамилия». */
  responsibleName: string
}

// --- Users & directory ---

export interface UserDto {
  id: string
  login: string
  firstName: string
  lastName: string
  role: Role
  /** Null for a root and whenever the viewer cannot see this reporting line. */
  managerId: string | null
  isDirectionRoot?: boolean
  /** Role in the company, free text («Инженер»); history in EmployeeCardDto. */
  jobTitle: string
  /** Legacy fixed list, replaced by jobTitle; dropped after the MVP. */
  positionId: string | null
  /** The department: set explicitly, never inherited. */
  unitId: string | null
  divisionScope: EmployeeDivisionScope
  divisionIds: string[]
  /** Leadership assignments do not change the main department or grant access. */
  headedUnitIds: string[]
  /** The office — a place shared by departments; optional, one at most. */
  officeId: string | null
  phone: string | null
  email: string | null
  /** ISO; null until the first sign-in. */
  lastLoginAt: string | null
  /** «Администратор»: every admin right (rights.ts). */
  isAdmin: boolean
  /** The admin rights in effect — only on the viewer's own UserDto (`me`), never in the directory. */
  rights?: AdminRight[]
  /** Personal open-task access — only on the viewer's own UserDto. */
  taskVisibilityScope?: TaskVisibilityScope
  disabled: boolean
  /** Changes with every new photo; null = no photo, show initials. URL: avatarUrl(user). */
  avatarVersion: string | null
  /** Seen by everyone, like the contacts; null = not filled in. */
  workSchedule: WorkSchedule | null
}

/** The photo of a user with avatarVersion set; the version in the query keeps caches honest. */
export const avatarUrl = (user: Pick<UserDto, 'id' | 'avatarVersion'>): string | null =>
  user.avatarVersion ? `/api/users/${user.id}/avatar?v=${encodeURIComponent(user.avatarVersion)}` : null

export interface JobTitleEntryDto {
  title: string
  /** ISO. */
  changedAt: string
  /** Null for the person's own entry at registration and for migrated data. */
  changedBy: string | null
}

/** GET /api/users/:id — the employee card. */
export interface EmployeeCardDto {
  user: UserDto
  /** Newest first; the first entry is the current job title. */
  jobTitleHistory: JobTitleEntryDto[]
  /** Direct reports, active ones first. */
  reportIds: string[]
  /** YYYY-MM-DD; null when not given or when the viewer may not see it (only the person, those above, admins). */
  birthDate: string | null
  /** The viewer may see (and, above or admin, set) the birthday — show the field even when empty. */
  canSeeBirthDate: boolean
  /**
   * The account has a password and a code from the app (registration finished and not reset since) — the only account «Новый пароль»
   * works for. Not `lastLoginAt`: that survives «Сбросить вход». A yes or no, never the secrets.
   */
  signInSet: boolean
}

export interface DirectoryItem {
  id: string
  name: string
}

export type DirectionSettingsPerson = Pick<UserDto, 'id' | 'role' | 'managerId' | 'firstName' | 'lastName' | 'disabled' | 'isDirectionRoot'>

export interface MeResponse {
  me: UserDto
}

export interface DirectoryResponse {
  /** Membership of the viewer's tree, separate from the company-wide contact directory. */
  tree?: { rootId: string | null; userIds: string[]; unitIds: string[]; divisionIds: string[]; officeIds: string[]; assignableUserIds: string[] }
  users: UserDto[]
  positions: DirectoryItem[]
  divisions: DivisionDto[]
  units: DepartmentDto[]
  /** Offices: places shared by departments (wave C). */
  offices: OfficeDto[]
}

/** Lowercase latin login chosen by the admin, e.g. `member01`. */
export const Login = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9._-]{2,31}$/, 'Логин: 3–32 символа, латиница, цифры, точка, дефис, подчёркивание')

const Name = z.string().trim().min(1).max(60)
const NullableId = z.string().min(1).nullable()

/** Role in the company, written by the person at registration; no fixed list. */
export const JobTitle = z.string().trim().min(1, 'Укажите свою роль в компании').max(120)
const Phone = z
  .string()
  .trim()
  .max(32)
  .regex(/^[+\d\s()-]*$/, 'Телефон: цифры, пробелы, скобки, дефис и +')
  .transform((value) => value || null)
  .nullable()
const Email = z
  .union([z.literal(''), z.email('Почта указана с ошибкой').max(254)])
  .transform((value) => value || null)
  .nullable()
/** Optional birthday, YYYY-MM-DD; empty clears it. */
const BirthDate = z
  .union([z.literal(''), z.iso.date('Дата рождения указана с ошибкой')])
  .transform((value) => value || null)
  .nullable()

export const WORK_FORMATS = ['office', 'hybrid', 'remote'] as const
export type WorkFormat = (typeof WORK_FORMATS)[number]
export const WORK_FORMAT_LABELS: Record<WorkFormat, string> = { office: 'офис', hybrid: 'гибрид', remote: 'удалёнка' }

const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Время в формате ЧЧ:ММ')

/** Work schedule in the card: days 1 = Monday … 7 = Sunday, hours, format. */
export const WorkSchedule = z
  .object({
    days: z
      .array(z.number().int().min(1).max(7))
      .min(1, 'Выберите хотя бы один день')
      .max(7)
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    from: ClockTime,
    to: ClockTime,
    format: z.enum(WORK_FORMATS),
  })
  .refine((schedule) => schedule.from < schedule.to, { message: 'Конец дня должен быть позже начала', path: ['to'] })
export type WorkSchedule = z.infer<typeof WorkSchedule>

export const CreateUserInput = z.object({
  ...employeeDivisionFields,
  login: Login,
  firstName: Name,
  lastName: Name,
  /** Admins choose (required for them); for anyone else the inviter becomes the manager. */
  managerId: NullableId.default(null),
  /** Optional hint; the person confirms or rewrites it at registration. */
  jobTitle: z.string().trim().max(120).default(''),
  /** Legacy, see UserDto.positionId. */
  positionId: NullableId.default(null),
  unitId: NullableId.default(null),
  /** The form fills in the manager's office; the server takes what came. */
  officeId: NullableId.default(null),
  isAdmin: z.boolean().default(false),
}).refine(validEmployeeDivisionFields, { message: 'Укажите режим и полный список подразделений', path: ['divisionIds'] })
export type CreateUserInput = z.infer<typeof CreateUserInput>

export const UpdateUserInput = z
  .object({
    ...employeeDivisionFields,
    firstName: Name,
    lastName: Name,
    jobTitle: JobTitle,
    managerId: z.string().min(1),
    birthDate: BirthDate,
    /** Like the birthday: someone above or an admin may correct it. */
    workSchedule: WorkSchedule.nullable(),
    /** Legacy, see UserDto.positionId. */
    positionId: NullableId,
    unitId: NullableId,
    officeId: NullableId,
    isAdmin: z.boolean(),
    isDirectionRoot: z.boolean(),
  })
  .partial()
  .refine(validEmployeeDivisionFields, { message: 'Укажите режим и полный список подразделений', path: ['divisionIds'] })
export type UpdateUserInput = z.infer<typeof UpdateUserInput>

/** PATCH /api/users/me — the only part of the card a person edits themselves. */
export const UpdateMyContactsInput = z
  .object({ phone: Phone, email: Email, birthDate: BirthDate, workSchedule: WorkSchedule.nullable() })
  .partial()
export type UpdateMyContactsInput = z.infer<typeof UpdateMyContactsInput>

export interface InviteLinkResponse {
  inviteUrl: string
  expiresAt: string
}

export interface CreateUserResponse extends InviteLinkResponse {
  user: UserDto
}

// --- Auth ---

export const LoginInput = z.object({
  login: Login,
  password: z.string().min(1).max(256),
})
export type LoginInput = z.infer<typeof LoginInput>

export interface LoginResponse {
  /** Short-lived (5 min) token for step 2. */
  challenge: string
}

export const TotpCode = z.string().trim().regex(/^\d{6}$/, 'Код — 6 цифр')

export const VerifyInput = z
  .object({
    challenge: z.string().min(1),
    code: TotpCode.optional(),
    recoveryCode: z.string().trim().min(1).max(64).optional(),
  })
  .refine((input) => Boolean(input.code) !== Boolean(input.recoveryCode), {
    message: 'Нужен либо код из приложения, либо резервный код',
  })
export type VerifyInput = z.infer<typeof VerifyInput>

export interface InviteInfo {
  login: string
  firstName: string
  lastName: string
  /** The inviter's hint, '' when none. */
  jobTitle: string
  /** Base32 secret to type in by hand when the QR code can't be scanned. */
  totpSecret: string
  otpauthUri: string
}

export const AcceptInviteInput = z.object({
  password: z.string().min(1).max(256),
  code: TotpCode,
  /** Required: nobody registers without a role in the company. */
  jobTitle: JobTitle,
  phone: Phone.default(null),
  email: Email.default(null),
  birthDate: BirthDate.default(null),
})
export type AcceptInviteInput = z.infer<typeof AcceptInviteInput>

export interface AcceptInviteResponse extends MeResponse {
  /** Shown once; the server keeps only hashes. */
  recoveryCodes: string[]
}

/** GET /api/auth/password/:token — who the link is for. Never the secret of the code from the app (the invitation shows it, this does not). */
export interface PasswordLinkInfo {
  login: string
  firstName: string
  lastName: string
}

/** POST /api/auth/password/:token — the new password, confirmed by the current code from the app or a recovery code (one of the two). */
export const ChangePasswordInput = z
  .object({
    password: z.string().min(1).max(256),
    code: TotpCode.optional(),
    recoveryCode: z.string().trim().min(1).max(64).optional(),
  })
  .refine((input) => Boolean(input.code) !== Boolean(input.recoveryCode), {
    message: 'Нужен либо код из приложения, либо резервный код',
  })
export type ChangePasswordInput = z.infer<typeof ChangePasswordInput>

// --- Tasks ---

export interface WorkspaceDto extends DirectoryResponse {
  weeklyAwards?: { publishedAt: string; expiresAt: string; result: TopFivePayload } | null
  briefWorkloads?: Record<string, LoadLevel>
  me: UserDto
  /** Visible top-level tasks and visible subtasks (`parentId` set). */
  tasks: Task[]
  /**
   * Set when the list is a window (the web's GET /api/workspace, «Долг» 16): a done task completed before this instant (ISO) is left
   * out unless a task of the window needs it (a parent, a subtask); the older ones come from the archive, the search and links.
   * Absent: every visible task (the AI assistants, a server before the window).
   */
  doneSince?: string
}

export interface ChecklistItemDto {
  id: string
  text: string
  done: boolean
  sort: number
}

export interface TaskEventDto {
  id: string
  type: string
  actorId: string | null
  at: string
  payload: Record<string, unknown>
}

export interface DueRequestDto {
  id: string
  taskId: string
  requestedBy: string
  newDueDate: string
  newDueTime: string | null
  reason: string
  state: 'pending' | 'approved' | 'rejected'
  createdAt: string
}

export interface TaskDetailsDto {
  task: Task
  /** Author of the active decline, even if it is outside the visible history page. */
  declinedById?: string | null
  /** Eligible new members of an open task, computed before projecting the author's identity. */
  openResponsibleCandidateIds?: string[]
  /** Independent of the limited history page; server always supplies this field. */
  currentSubmission?: { eventId: string; submittedAt: string } | null
  /** The current reviewer's instructions while this viewer can resubmit the returned task. */
  currentReturnReason?: string
  parent: Task | null
  subtasks: Task[]
  checklist: ChecklistItemDto[]
  events: TaskEventDto[]
  pendingDueRequest: DueRequestDto | null
  /** Open «Горит» requests about this task: the one it sent (at most one) and those waiting for its author's answer. */
  hotRequests: HotRequestDto[]
  allowedActions: AllowedActions
}

export const CoexecutorsInput = z.object({ userIds: z.array(z.string().min(1)).max(20) })
export type CoexecutorsInput = z.infer<typeof CoexecutorsInput>

export const ObserversInput = z.object({ userIds: z.array(z.string().uuid()).max(20) })
export type ObserversInput = z.infer<typeof ObserversInput>

export const ChecklistItemInput = z.object({ text: ChecklistText })
export type ChecklistItemInput = z.infer<typeof ChecklistItemInput>

export const ChecklistItemPatch = z
  .object({ text: z.string().trim().min(1).max(500), done: z.boolean() })
  .partial()
export type ChecklistItemPatch = z.infer<typeof ChecklistItemPatch>

export const DecideDueRequestInput = z.object({
  approve: z.boolean(),
  comment: z.string().trim().max(1000).optional(),
})
export type DecideDueRequestInput = z.infer<typeof DecideDueRequestInput>

/** «Отказаться»: the reason goes to the author with the notification. */
export const DeclineTaskInput = z.object({ comment: z.string().trim().min(1, 'Напишите причину отказа').max(2000) })
export type DeclineTaskInput = z.infer<typeof DeclineTaskInput>

/*
 * Stage 3–4 additions (all under /api, session required).
 *
 * Chats — `chatKey` is 'general' or a task id. Task chats follow task visibility; done tasks are read-only.
 *   GET    /api/chats/:chatKey/messages?before=<ISO>&limit=<1..100> -> MessagesPage (newest first)
 *   POST   /api/chats/:chatKey/messages  MessageInput      -> MessageDto
 *   PATCH  /api/messages/:id             MessageInput      -> MessageDto  (author, within 15 min)
 *   DELETE /api/messages/:id                               -> 204         (author, within 15 min; soft delete)
 *   POST   /api/chats/:chatKey/read                        -> 204         (marks everything up to now as read)
 *   GET    /api/chats/unread                               -> UnreadDto
 *   GET    /api/ws?v=2  (WebSocket, session cookie)        -> server pushes WsEvent JSON frames; `v` is LIVE_PROTOCOL, and a socket
 *                                                             opened without it is sent the events of an app before «Долг» 16
 *
 * Attachments (task files; ≤ 25 MB each; visibility = task visibility)
 *   GET    /api/tasks/:id/attachments                      -> AttachmentDto[]
 *   POST   /api/tasks/:id/attachments  multipart, field `file` -> AttachmentDto
 *   GET    /api/attachments/:id                            -> the file (inline for images/PDF, download otherwise; ETag, 304 for If-None-Match)
 *   GET    /api/attachments/:id/preview                    -> PNG/JPEG/WebP/GIF only: a webp copy up to 320 px wide, cached for good;
 *                                                             the file itself when the picture cannot be read; 404 for other types
 *   DELETE /api/attachments/:id                            -> 204 (uploader, task author or owner; task not done)
 *
 * Web push (PWA)
 *   GET    /api/push/public-key                            -> PushPublicKeyResponse
 *   POST   /api/push/subscriptions  PushSubscriptionInput  -> 204 (upsert by endpoint for the current user)
 *   DELETE /api/push/subscriptions  PushUnsubscribeInput   -> 204
 *   POST   /api/push/test                                  -> PushTestResponse (sends a test notification to the current user)
 */

export const MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

/** 'general', a task id or a group/direct chat id (stage 4.5). */
export const ChatKey = z.union([z.literal('general'), z.uuid()])
export type ChatKey = z.infer<typeof ChatKey>

/** Files in one chat message; each up to ATTACHMENT_MAX_BYTES, like task files. */
export const MESSAGE_FILES_MAX = 10

/** A new message: text, files uploaded with POST /chats/:chatKey/files, or both. */
export const MessageInput = z
  .object({
    body: z.string().trim().max(4000),
    attachmentIds: z.array(z.uuid()).max(MESSAGE_FILES_MAX).optional(),
  })
  .refine((input) => input.body.length > 0 || (input.attachmentIds?.length ?? 0) > 0, {
    message: 'Напишите сообщение или прикрепите файл',
    path: ['body'],
  })
export type MessageInput = z.infer<typeof MessageInput>

/** PATCH /api/messages/:id changes the text only; files stay as sent. */
export const MessageEditInput = z.object({ body: z.string().trim().min(1).max(4000) })
export type MessageEditInput = z.infer<typeof MessageEditInput>

export interface AttachmentDto {
  id: string
  taskId: string | null
  messageId: string | null
  fileName: string
  sizeBytes: number
  mime: string
  uploadedBy: string
  createdAt: string
  /** Relative URL to open or download the file. */
  url: string
  /** Relative URL of a small copy (webp, up to 320 px wide) for the thumbnails; null for anything but a picture. Opening stays `url`. */
  previewUrl: string | null
}

/**
 * System messages have no author. The general chat hosts the weekly top five and the colleague poll.
 * Manager reports appear in each recipient's private summary chat.
 */
export const MESSAGE_KINDS = ['top_five', 'colleague_poll', 'manager_summary'] as const
export type MessageKind = (typeof MESSAGE_KINDS)[number]

export interface TopFivePayload {
  /** The rated week, YYYY-MM-DD, Monday… */
  from: string
  /** …to the day it was announced. */
  to: string
  rows: { userId: string; place: number; points: number }[]
  /** The sixth row «по мнению коллег»: the poll winner; absent when nobody voted. Vote counts are never shown. */
  colleagues?: { userId: string }
}

export interface ColleaguePollPayload {
  pollId: string
  /** Monday of the week, YYYY-MM-DD. */
  weekFrom: string
}

export interface ManagerSummaryTask {
  taskId: string
  title: string
  assignees: { id: string; name: string }[]
  authorName: string
  /** The recipient personally assigned this task down their reporting line. */
  personal: boolean
  completedAt: string
  result: string | null
  events: { at: string; text: string }[]
}

export interface ManagerSummaryPayload {
  period: 'week' | 'month'
  /** Calendar dates in Moscow for the main reporting period. */
  from: string
  to: string
  scheduledAt: string
  tasks: ManagerSummaryTask[]
}

export interface MessageDto {
  id: string
  chatKey: ChatKey
  taskId: string | null
  /** A group or direct chat; null for the general chat and task chats. */
  chatId: string | null
  /** Null for a system message (kind set). */
  authorId: string | null
  /** Null for an ordinary message. */
  kind: MessageKind | null
  /** Discriminated by kind; null for an ordinary message. */
  payload: TopFivePayload | ColleaguePollPayload | ManagerSummaryPayload | null
  /** Empty string when deleted. */
  body: string
  createdAt: string
  editedAt: string | null
  deleted: boolean
  /** User ids mentioned with @login in the body. */
  mentions: string[]
  attachments: AttachmentDto[]
  /** Written through an AI assistant: its name («Claude», «ChatGPT»); null when typed in the app. */
  via: string | null
}

export interface MessagesPage {
  messages: MessageDto[]
  /** Pass as `before` to load older messages; null when there are no more. */
  nextBefore: string | null
}

export interface UnreadDto {
  general: number
  /** Only task chats with unread messages. */
  tasks: Record<string, number>
  /** Only group and direct chats with unread messages, by chat id. */
  chats: Record<string, number>
}

export type WsEvent =
  | { type: 'message.created' | 'message.updated' | 'message.deleted'; message: MessageDto }
  | { type: 'chat.read'; chatKey: ChatKey; userId: string }
  /** A group or direct chat was created, renamed, closed, deleted or restored, or its members changed: refetch the list. */
  | { type: 'chat.changed'; chatId: string }
  /**
   * Something about the task changed. On a channel of LIVE_PROTOCOL 2, `task` is the task as it is now — the same for everyone who
   * sees it — to put in place of the old one; without it, clients refetch what they show.
   */
  | { type: 'task.changed'; taskId: string; task?: Task }
  /** LIVE_PROTOCOL 2: the recipient no longer sees the task (it moved away, its family changed, it is gone): drop it. */
  | { type: 'task.removed'; taskId: string; permanent?: true }
  /** Content was permanently removed: invalidate snapshots and separately loaded analytics; reveals no ids or titles. */
  | { type: 'data.changed' }
  /** LIVE_PROTOCOL 2: who sees which tasks has changed (participants, a parent): load the list again. */
  | { type: 'tasks.resync' }
  /** The recipient's feed changed (new item or read marks); the bell refetches. */
  | { type: 'notifications.changed' }
  /** Personal reminders changed; only their owner receives this content-free invalidation. */
  | { type: 'task.reminders.changed' }
  | { type: 'daily.reports.changed' }
  /** Personal attention changed: refetch its events/summary without exposing task IDs or content on the channel. */
  | { type: 'task.attention.changed' }
  /** Someone joined, moved, changed role or was disabled: refetch the workspace (tree and visibility). */
  | { type: 'directory.changed' }

/**
 * The protocol of the live channel. The web opens /api/ws?v=2 and gets tasks in `task.changed`, and `task.removed` and `tasks.resync`
 * («Долг» 16). A socket without it (an app not yet updated) gets the old events only — `task.changed {taskId}` where a task was
 * dropped, `directory.changed` where the list is to be loaded again — and reloads the list on either, as before.
 */
export const LIVE_PROTOCOL = 2

export interface PushPublicKeyResponse {
  /** VAPID public key (base64url), or null when push is not configured on the server. */
  publicKey: string | null
}

export const PushSubscriptionInput = z.object({
  endpoint: z.url(),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
})
export type PushSubscriptionInput = z.infer<typeof PushSubscriptionInput>

export const PushUnsubscribeInput = z.object({ endpoint: z.url() })
export type PushUnsubscribeInput = z.infer<typeof PushUnsubscribeInput>

/** What the test push did, per device of the current user. */
export interface PushTestResponse {
  sent: number
  /** Subscriptions the push service reported gone; the server deleted them. */
  removed: number
  failed: number
}

/*
 * Stage 5: notifications (session required).
 *
 *   GET  /api/notifications?before=<ISO>&limit=<1..100>   -> NotificationsPage (newest first)
 *   GET  /api/notifications/unread                        -> UnreadNotificationsDto
 *   POST /api/notifications/read    ReadNotificationsInput -> 204 (ids, a task's or the general chat's items, or everything)
 *   GET  /api/notifications/prefs                         -> NotificationPrefDto[] (kinds the user can get)
 *   PUT  /api/notifications/prefs   NotificationPrefInput  -> NotificationPrefDto
 * WsEvent { type: 'notifications.changed' } goes to the recipient on every new item and read mark.
 */

export interface NotificationDto {
  id: string
  kind: NotificationKind
  taskId: string | null
  /** A group or direct chat (kind 'chat_message'); opens with `?chat=<id>`. */
  chatId: string | null
  /** Exact due request behind this notification's latest event; null/absent when unavailable or no longer visible.
   * This is a reference, not permission to decide: compare with the task's current pending request and allowed actions.
   */
  dueRequestId?: string | null
  /** Russian text built by the server, the same as in the push. */
  title: string
  body: string
  createdAt: string
  readAt: string | null
}

export interface NotificationsPage {
  items: NotificationDto[]
  /** Pass as `before` for older items; null when there are no more. */
  nextBefore: string | null
}

export interface UnreadNotificationsDto {
  count: number
}

/**
 * `ids`: those items; `taskId`: everything about the task (it was just opened); `chatId`: everything about
 * a group or direct chat (it was just opened); `general`: everything about the general chat (mentions there,
 * the top five of the week, the colleague poll) — it was just opened; none: everything.
 */
export const ReadNotificationsInput = z.object({
  ids: z.array(z.uuid()).min(1).max(200).optional(),
  taskId: z.uuid().optional(),
  chatId: z.uuid().optional(),
  general: z.literal(true).optional(),
})
export type ReadNotificationsInput = z.infer<typeof ReadNotificationsInput>

export interface NotificationPrefDto {
  kind: NotificationKind
  push: PushMode
  /** Telegram, the same three modes; «Не присылать» unless the person has linked a chat and chose otherwise. */
  telegram: PushMode
}

/** One channel or both; a client that knows only pushes sends `{ kind, push }`. */
export const NotificationPrefInput = z
  .object({ kind: z.enum(NOTIFICATION_KINDS), push: z.enum(PUSH_MODES).optional(), telegram: z.enum(PUSH_MODES).optional() })
  .refine((input) => input.push !== undefined || input.telegram !== undefined, { message: 'push or telegram is required' })
export type NotificationPrefInput = z.infer<typeof NotificationPrefInput>

/*
 * Wave B (session required).
 *
 *   GET  /api/features                                    -> FeaturesDto (what this server has on)
 */

export interface FeaturesDto {
  /** HELP_TOURS: «Показать» in «Помощь», the first-entry overview and its welcome (wave D); the trial `?tour=test`. */
  helpTours: boolean
  /** Telegram is configured (the bot token and username); null hides everything about it. */
  telegram: { botUsername: string } | null
}

/*
 * Wave D (session required): the first-entry overview of the person themself (onboarding.ts).
 *
 *   GET   /api/me/onboarding                              -> OnboardingDto
 *   PATCH /api/me/onboarding   OnboardingInput            -> OnboardingDto (an action that changes nothing writes nothing)
 */

export interface OnboardingDto {
  /** 'none': the person worked before the overview was switched on; it is never offered by itself, «Помощь» has it. */
  status: OnboardingStatus | 'none'
  /** Where an interrupted overview goes on from. */
  stepId: BasicsStepId | null
  /** The welcome is due at this entry: HELP_TOURS is on and the person was offered it (or «Позже» has run out). */
  offer: boolean
}

export const OnboardingInput = z.object({
  action: z.enum(ONBOARDING_ACTIONS),
  stepId: z.enum(BASICS_STEP_IDS).nullish(),
})
export type OnboardingInput = z.infer<typeof OnboardingInput>

/*
 * A phone's note about how a link from a push went (session required; written to the server log).
 *
 *   POST /api/diagnostics   DiagnosticsInput (≤ 2 KB)      -> 204
 */

/** Ids and flags only, never task texts: what the service worker or the page did with a tapped push. */
const ConnectivityId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const DiagnosticDuration = z.number().finite().min(0).max(86_400_000)

/** A closed vocabulary: no URLs, headers, exception text, message text or credentials. */
export const ConnectivityEvent = z.object({
  kind: z.enum(['ws.attempt', 'ws.open', 'ws.close', 'visibility', 'network', 'http.done', 'http.error']),
  at: z.number().int().min(0).max(8_640_000_000_000_000),
  requestId: ConnectivityId.optional(),
  route: z.enum(['workspace', 'unread', 'notifications', 'attention', 'chat', 'other']).optional(),
  durationMs: DiagnosticDuration.optional(),
  status: z.number().int().min(100).max(599).optional(),
  code: z.number().int().min(0).max(4999).optional(),
  reason: z.enum(['transport', 'hidden', 'timeout', 'auth', 'retry', 'stable', 'abort', 'online', 'offline', 'error']).optional(),
  source: z.enum(['network', 'cache']).optional(),
  inflight: z.number().int().min(0).max(1000).optional(),
  visible: z.boolean().optional(),
  delayMs: DiagnosticDuration.optional(),
}).strict()
export type ConnectivityEvent = z.infer<typeof ConnectivityEvent>

export const ConnectivityDiagnosticsInput = z.object({
  source: z.enum(['page', 'sw']),
  event: z.literal('connectivity'),
  details: z.object({
    runId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
    events: z.array(ConnectivityEvent).min(1).max(12),
    dropped: z.number().int().min(0).max(1_000_000).optional(),
  }).strict(),
}).strict()
export type ConnectivityDiagnosticsInput = z.infer<typeof ConnectivityDiagnosticsInput>

// Keep installed workers' push notes, with their actual ids/flags rather than arbitrary string dictionaries.
const LinkDiagnosticsInput = z.object({
  source: z.literal('page'),
  event: z.literal('link'),
  details: z.object({
    via: z.enum(['message', 'mailbox', 'start']).optional(),
    taskId: z.uuid().nullable().optional(),
    inData: z.boolean().nullable().optional(),
    action: z.enum(['already-open', 'opened']).optional(),
    loaded: z.boolean().optional(),
    found: z.boolean().optional(),
  }).strict().default({}),
}).strict()
const PushDiagnosticsInput = z.object({
  source: z.literal('sw'),
  event: z.literal('push-click'),
  details: z.object({
    window: z.boolean(),
    focus: z.enum(['ok', 'refused']).optional(),
    action: z.enum(['openWindow', 'message', 'none', 'navigate']),
    stored: z.boolean().optional(),
    taskId: z.uuid().nullable().optional(),
  }).strict(),
}).strict()
export const DiagnosticsInput = z.union([ConnectivityDiagnosticsInput, LinkDiagnosticsInput, PushDiagnosticsInput])
export type DiagnosticsInput = z.infer<typeof DiagnosticsInput>

/*
 * Stage 4: show to the owner (session required unless noted).
 *
 * Tasks
 *   POST   /api/tasks/:id/ping                             -> 204 (author, owner or admin → the responsible gets a push
 *                                                                  at once; 409 'conflict' within PING_COOLDOWN_MINUTES)
 *   GET    /api/tasks/search?q=<2..200 chars>              -> TaskSearchResponse (visible tasks whose chat has every word)
 *
 * People
 *   PUT    /api/users/me/avatar   multipart, field `file`  -> UserDto (png/jpeg/webp ≤ AVATAR_MAX_BYTES)
 *   DELETE /api/users/me/avatar                           -> UserDto
 *   GET    /api/users/:id/avatar?v=<avatarVersion>         -> the image (long cache; the version changes with the photo)
 *
 * Rating (rules in rating.ts)
 *   GET    /api/rating?period=week|month&at=YYYY-MM-DD     -> RatingDto (the week Mon–Fri or the month containing `at`;
 *                                                             default today, Moscow)
 *
 * AI assistants (MCP over OAuth). The MCP endpoint itself is /mcp (Bearer token), outside /api.
 *   GET    /api/ai-connections                             -> AiConnectionDto[] (the viewer's connected assistants)
 *   DELETE /api/ai-connections/:id                         -> 204 (revokes every token of that connection)
 *   GET    /api/oauth/requests/:id                         -> OAuthRequestDto (the consent screen at /oauth/consent?request=<id>)
 *   POST   /api/oauth/requests/:id/decision OAuthDecisionInput -> OAuthDecisionResponse (where to send the browser next)
 */

export const PING_COOLDOWN_MINUTES = 30
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024

const DivisionFilterFields = {
  employeeDivisionId: z.uuid().transform((id) => id.toLowerCase()).optional(),
  taskDivisionId: z.uuid().transform((id) => id.toLowerCase()).optional(),
  taskDivisionScope: z.enum(['company', 'unspecified']).optional(),
  includeCompany: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
}
const consistentTaskDivision = (value: { taskDivisionScope?: string; taskDivisionId?: string; includeCompany?: boolean }) => !value.taskDivisionScope || !value.taskDivisionId && !value.includeCompany
const taskDivisionConflict = { message: 'Выберите подразделение или отдельный охват задач.', path: ['taskDivisionScope'] }
export const TaskSearchQuery = z.object({ q: z.string().trim().min(2).max(200), ...DivisionFilterFields }).refine(consistentTaskDivision, taskDivisionConflict)
export type TaskSearchQuery = z.infer<typeof TaskSearchQuery>

export interface TaskSearchResponse {
  /** Visible tasks with every word of the query in their chat (not deleted messages); at most 200. */
  taskIds: string[]
}

// --- Tasks outside the window of the list («Долг» 16): by id and the archive ---

/** At most this many ids in one POST /api/tasks/by-ids (the same as the matches of the chat search). */
export const TASKS_BY_IDS_MAX = 200
export const TasksByIdsInput = z.object({ ids: z.array(z.uuid()).min(1).max(TASKS_BY_IDS_MAX) })
export type TasksByIdsInput = z.infer<typeof TasksByIdsInput>

export interface TasksResponse {
  /** The visible ones of the asked ids, each with its family: its top-level task and every subtask of it the viewer sees. */
  tasks: Task[]
}

/** A page of the archive: its size by default, and at most. */
export const ARCHIVE_PAGE = 50
export const ARCHIVE_PAGE_MAX = 100

/** GET /api/tasks/archive: done top-level tasks the viewer sees, newest completion first; the filters are those of the board. */
export const TaskArchiveQuery = z.object({
  ...DivisionFilterFields,
  /** Where the page starts: `next` of the previous page, or the workspace's `doneSince` for the first page past the window. */
  before: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(ARCHIVE_PAGE_MAX).default(ARCHIVE_PAGE),
  /** Every word in the title, the description or the responsible's name, any case, ё = е (the board's search, matchesQuery). */
  q: z.string().trim().max(200).optional(),
  /** «Закрыта с … по …»: Moscow dates of completion, both ends inclusive. */
  from: DateString.optional(),
  to: DateString.optional(),
  responsibleId: z.uuid().optional(),
  authorId: z.uuid().optional(),
  /** The department of the responsible, as on the board. */
  unitId: z.uuid().optional(),
  priority: z.enum(PRIORITIES).optional(),
}).refine(consistentTaskDivision, taskDivisionConflict)
export type TaskArchiveQuery = z.infer<typeof TaskArchiveQuery>

export interface TaskArchivePage {
  /** The done top-level tasks of the page, newest first, then the subtasks of them the viewer sees. */
  tasks: Task[]
  /** Where the next page starts (`before`); null after the last one. */
  next: string | null
}

/** GET /tasks/archive?scope=all: all currently authorized history, without the workspace age window. */
export const TaskHistoryQuery = z.strictObject({
  ...TaskArchiveQuery.shape,
  scope: z.literal('all'),
  from: CalendarDay.optional(),
  to: CalendarDay.optional(),
  dueFrom: CalendarDay.optional(),
  dueTo: CalendarDay.optional(),
  windowFrom: CalendarDay.optional(),
  windowTo: CalendarDay.optional(),
  status: z.enum(TASK_STATUSES).optional(),
}).refine(consistentTaskDivision, taskDivisionConflict).superRefine((value, ctx) => {
  for (const [start, end] of [['dueFrom', 'dueTo'], ['windowFrom', 'windowTo']] as const) {
    if ((value[start] === undefined) !== (value[end] === undefined)) ctx.addIssue({ code: 'custom', path: [value[start] === undefined ? start : end], message: 'Нужны обе границы' })
    if (value[start] && value[end] && value[start]! > value[end]!) ctx.addIssue({ code: 'custom', path: [end], message: 'Начало позже окончания' })
  }
  if (value.dueFrom !== undefined && value.windowFrom !== undefined) ctx.addIssue({ code: 'custom', path: ['windowFrom'], message: 'Диапазоны срока и окна несовместимы' })
  if (value.from && value.to && value.from > value.to) ctx.addIssue({ code: 'custom', path: ['to'], message: 'Начало позже окончания' })
})
export type TaskHistoryQuery = z.infer<typeof TaskHistoryQuery>

export interface TaskHistoryPage {
  /** Authorized full family context; matchingIds identifies rows matching this page's filters. */
  tasks: Task[]
  matchingIds: string[]
  next: string | null
  complete: boolean
}

export const RATING_PERIODS = ['week', 'month'] as const
export type RatingPeriod = (typeof RATING_PERIODS)[number]

export const RatingQuery = z.object({
  period: z.enum(RATING_PERIODS).default('week'),
  at: z.iso.date().optional(),
})
export type RatingQuery = z.infer<typeof RatingQuery>

export interface RatingRowDto {
  userId: string
  /** 1-based; equal points share nothing — ties go by doneOnTime, then by last name. */
  place: number
  points: number
  /** Tasks finished in the period, and how many of them on time. */
  done: number
  doneOnTime: number
}

export interface RatingDto {
  period: RatingPeriod
  /** YYYY-MM-DD, inclusive. */
  from: string
  to: string
  rows: RatingRowDto[]
  /** Active people with no rated task events in the period — listed below, without a place. */
  noTasks: string[]
}

export interface RatingRangeDto extends Omit<RatingDto, 'period'> {
  period: 'range' | 'all'
}

export interface AiConnectionDto {
  id: string
  /** As the assistant introduced itself («Claude», «ChatGPT»). */
  clientName: string
  createdAt: string
  lastUsedAt: string | null
}

export interface OAuthRequestDto {
  id: string
  clientName: string
  /** Where the browser returns after the decision, host only («claude.ai»). */
  redirectHost: string
}

export const OAuthDecisionInput = z.object({ approve: z.boolean() })
export type OAuthDecisionInput = z.infer<typeof OAuthDecisionInput>

export interface OAuthDecisionResponse {
  redirectUrl: string
}

/*
 * Stage 4.5: group and direct chats, files in every chat, the colleague poll (session required).
 *
 * Group and direct chats (access rules). Only active members see a chat; its messages,
 * read marks and unread counters go through the /chats/:chatKey/* routes above with the chat id as the key.
 *   GET    /api/chats                                      -> ChatDto[] (the viewer's chats, latest activity first)
 *   GET    /api/chats/:id                                  -> ChatDto
 *   POST   /api/chats                CreateGroupChatInput  -> ChatDto (anyone; the creator is a member)
 *   POST   /api/chats/direct         CreateDirectChatInput -> ChatDto (finds or creates the pair's only chat)
 *   PATCH  /api/chats/:id            UpdateChatInput       -> ChatDto (group: the creator or an admin)
 *   POST   /api/chats/:id/members    AddChatMembersInput   -> ChatDto (group: the creator or an admin; someone added
 *                                                             back sees the whole history again)
 *   DELETE /api/chats/:id/members/:userId                  -> 204 (group: the creator or an admin; one's own id = leave)
 *   POST   /api/chats/:id/close                            -> ChatDto (group: the creator or an admin; read-only after)
 *   POST   /api/chats/:id/reopen                           -> ChatDto (group: the creator or an admin; writable again)
 *   DELETE /api/chats/:id                                  -> 204 (group: the creator or an admin; the history is kept)
 *   GET    /api/chats/deleted                              -> ChatDto[] (admins: deleted groups, without messages)
 *   POST   /api/chats/:id/restore                          -> ChatDto (admins: back with the whole history)
 * WsEvent { type: 'chat.changed' } goes to the members, and to those just removed.
 *
 * Files in chats: upload first, then send the message with their ids (MessageInput.attachmentIds).
 * Who may open a chat file = who sees its chat; MessageDto.attachments lists them, GET /api/attachments/:id opens them.
 *   POST   /api/chats/:chatKey/files  multipart, field `file` -> AttachmentDto (≤ ATTACHMENT_MAX_BYTES; whoever may
 *                                                             write in the chat; not in a message until sent)
 *
 * Colleague poll: opens Wednesday 12:00 Moscow (a day off → 12:00 of the next working day that week),
 * closes with the top five. Anonymous even for admins; vote counts are never shown.
 *   GET    /api/rating/poll                                -> ColleaguePollResponse (this week's poll)
 *   POST   /api/rating/poll/vote     PollVoteInput         -> ColleaguePollResponse (403 for oneself; 409 'conflict' for
 *                                                             a second vote or a closed poll)
 */

export const CHAT_KINDS = ['group', 'direct', 'summaries'] as const
export type ChatKind = (typeof CHAT_KINDS)[number]

/** What the viewer may do with a chat. A direct chat is never renamed, closed, deleted or left. */
export interface ChatActions {
  /** An active member of a chat that is neither closed nor deleted. */
  write: boolean
  /** Rename, add and remove members, close, delete: a group's creator and admins. */
  manage: boolean
  /** Any member of a group, the creator too. */
  leave: boolean
  /** Admins, for a deleted group. */
  restore: boolean
}

export interface ChatDto {
  id: string
  kind: ChatKind
  /** A group or summary channel's name; null for a direct chat (it shows the other person). */
  title: string | null
  createdBy: string
  createdAt: string
  /** Active members; for a direct chat both people. */
  memberIds: string[]
  /** A closed group: history only. */
  closedAt: string | null
  /** Set only in GET /chats/deleted. */
  deletedAt: string | null
  /** The newest message for the list, body cut to 200 characters ('' for files only); null when empty. */
  lastMessage: { authorId: string | null; body: string; createdAt: string } | null
  allowed: ChatActions
}

/** A group must have a name. */
export const ChatTitle = z.string().trim().min(1, 'Назовите чат').max(100)

export const CreateGroupChatInput = z.object({
  title: ChatTitle,
  /** Besides the creator; active employees, anyone in the company. */
  memberIds: z.array(z.uuid()).max(200).default([]),
})
export type CreateGroupChatInput = z.infer<typeof CreateGroupChatInput>

export const CreateDirectChatInput = z.object({ userId: z.uuid() })
export type CreateDirectChatInput = z.infer<typeof CreateDirectChatInput>

export const UpdateChatInput = z.object({ title: ChatTitle })
export type UpdateChatInput = z.infer<typeof UpdateChatInput>

export const AddChatMembersInput = z.object({ userIds: z.array(z.uuid()).min(1).max(200) })
export type AddChatMembersInput = z.infer<typeof AddChatMembersInput>

export interface ColleaguePollDto {
  id: string
  /** Monday of the week, YYYY-MM-DD. */
  weekFrom: string
  openedAt: string
  /** Null while voting is open, until the top five. */
  closedAt: string | null
  /** The viewer has voted; for whom is kept nowhere. */
  voted: boolean
  /** Set once closed; null when nobody voted. */
  winnerId: string | null
}

export interface ColleaguePollResponse {
  /** Eligible active colleagues for this viewer while the poll accepts their vote. */
  candidateIds?: string[]
  audienceRootId?: string | null
  /** Null before this week's poll opens. */
  poll: ColleaguePollDto | null
}

/** The server rechecks eligibility in the voter's current direction. */
export const PollVoteInput = z.object({ candidateId: z.uuid() })
export type PollVoteInput = z.infer<typeof PollVoteInput>

/*
 * Stage 4.5 H3: asking for «Горит» (access rules). The responsible already has a hot
 * task from another author: the author of the new one asks, the holder task's author (or the owner) answers.
 *   POST   /api/tasks/:id/hot-request    HotRequestInput       -> HotRequestDto (the task's author, who may set «Горит» on it;
 *                                                                400 when there is nothing to ask for; 409 'conflict' when
 *                                                                this task already asks)
 *   POST   /api/hot-requests/:id/decide  DecideHotRequestInput -> HotRequestDto (the holder task's author or the owner:
 *                                                                approve — the holder «Высокий», this task «Горит»;
 *                                                                reject — this task «Высокий»; 409 when already closed)
 *   DELETE /api/hot-requests/:id                              -> 204 (the requester takes it back)
 * A request closes by itself (cancelled) when either task is done, the holder is no longer hot, or the
 * responsible of the asking task changes. TaskDetailsDto.hotRequests shows the open ones on both cards.
 */

export const HOT_REQUEST_STATES = ['pending', 'approved', 'rejected', 'cancelled'] as const
export type HotRequestState = (typeof HOT_REQUEST_STATES)[number]

export interface HotRequestDto {
  id: string
  /** The task that wants «Горит». */
  taskId: string
  /** Shown even to someone who cannot open that task: the notification names it too. */
  taskTitle: string
  /** The responsible's current hot task; its author answers. */
  holderTaskId: string
  holderTaskTitle: string
  requestedBy: string
  comment: string | null
  state: HotRequestState
  createdAt: string
  /** Set once closed; null for one that closed by itself. */
  decidedBy: string | null
  decisionComment: string | null
}

export const HotRequestInput = z.object({ comment: z.string().trim().max(1000).optional() })
export type HotRequestInput = z.infer<typeof HotRequestInput>

export const DecideHotRequestInput = z.object({
  approve: z.boolean(),
  comment: z.string().trim().max(1000).optional(),
})
export type DecideHotRequestInput = z.infer<typeof DecideHotRequestInput>
