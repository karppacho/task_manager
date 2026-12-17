import type { DailyReportOwnItemInput, DailyReportTaskRef, DepartmentDivisionScope, EmployeeDivisionScope, ManagerSummaryTask, MessageKind, OnboardingStatus, RightsMap, TaskDivisionScope, TaskVisibilityScope, TopFivePayload, WorkSchedule } from '@task-manager/shared/model'
import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  date,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core'

// Conventions: snake_case columns, uuid PKs, timestamptz everywhere.
// Users are disabled; tasks may be permanently removed by their author.
// FKs to authorship columns are RESTRICT; owned child rows CASCADE.

const id = () => uuid('id').primaryKey().defaultRandom()
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const tstz = (name: string) => timestamp(name, { withTimezone: true })

export const roleEnum = pgEnum('role', ['owner', 'member'])
export const taskStatusEnum = pgEnum('task_status', ['new', 'in_progress', 'review', 'done'])
export const priorityEnum = pgEnum('priority', ['low', 'medium', 'high', 'hot'])
export const notificationModeEnum = pgEnum('notification_mode', ['instant', 'digest', 'off'])
export const notificationChannelEnum = pgEnum('notification_channel', ['in_app', 'push', 'telegram'])
export const dueRequestStateEnum = pgEnum('due_request_state', ['pending', 'approved', 'rejected'])

// ---------- directories ----------

/** One existing company, not a tenant registry. The product name and PWA identifiers are not stored here. */
export const companySettings = pgTable('company_settings', {
  id: integer('id').primaryKey().default(1),
  displayName: text('display_name').notNull().default('Моя компания'),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
}, table => [
  check('company_settings_singleton', sql`${table.id} = 1`),
  check('company_settings_name', sql`char_length(btrim(${table.displayName})) BETWEEN 1 AND 160`),
])

export const positions = pgTable('positions', {
  id: id(),
  name: text('name').notNull().unique(),
  sort: integer('sort').notNull().default(0),
})

/** Business directions; independent from departments, inherited rights and the management tree. */
export const divisions = pgTable('divisions', {
  id: id(),
  name: text('name').notNull(),
  sort: integer('sort').notNull().default(0),
  archivedAt: tstz('archived_at'),
  createdAt: createdAt(),
}, (t) => [
  check('divisions_name_not_blank', sql`btrim(regexp_replace(normalize(${t.name}, NFKC), '[[:space:]]+', ' ', 'g')) <> ''`),
  uniqueIndex('divisions_name_normalized_key').on(sql`lower(btrim(regexp_replace(normalize(${t.name}, NFKC), '[[:space:]]+', ' ', 'g')))`),
])

export const units = pgTable(
  'units',
  {
    id: id(),
    name: text('name').notNull().unique(),
    sort: integer('sort').notNull().default(0),
    // Admin rights granted to everyone in the department (rights.ts): { right: true }. A person's own setting wins.
    adminRights: jsonb('admin_rights').$type<RightsMap>().notNull().default({}),
    divisionScope: text('division_scope').$type<DepartmentDivisionScope>().notNull().default('all'),
    headUserId: uuid('head_user_id').references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
  },
  (t) => [
    check('units_name_not_blank', sql`btrim(name) <> ''`),
    uniqueIndex('units_name_lower_key').on(sql`lower(btrim(${t.name}))`),
    check('units_admin_rights_object', sql`jsonb_typeof(admin_rights) = 'object'`),
    check('units_division_scope', sql`${t.divisionScope} IN ('all', 'selected')`),
    index('units_head_user_idx').on(t.headUserId),
  ],
)

/** Offices (wave C): places shared by departments; a person has at most one, apart from the department. */
export const offices = pgTable(
  'offices',
  {
    id: id(),
    name: text('name').notNull(),
    address: text('address'),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [check('offices_name_not_blank', sql`btrim(name) <> ''`), uniqueIndex('offices_name_lower_key').on(sql`lower(btrim(${t.name}))`)],
)

// ---------- users & auth ----------

export const users = pgTable(
  'users',
  {
    id: id(),
    // Stored lowercased (enforced by CHECK) so the unique constraint is case-insensitive.
    login: text('login').notNull().unique(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    role: roleEnum('role').notNull().default('member'),
    // The company tree: everyone but the owner has a manager; never deleted, so RESTRICT.
    managerId: uuid('manager_id').references((): AnyPgColumn => users.id, { onDelete: 'restrict' }),
    isDirectionRoot: boolean('is_direction_root').notNull().default(false),
    // Role in the company, free text; past values in user_job_titles.
    jobTitle: text('job_title').notNull().default(''),
    // Legacy fixed list, replaced by job_title; dropped after the MVP.
    positionId: uuid('position_id').references(() => positions.id, { onDelete: 'set null' }),
    unitId: uuid('unit_id').references(() => units.id, { onDelete: 'set null' }),
    divisionScope: text('division_scope').$type<EmployeeDivisionScope>().notNull().default('unspecified'),
    // Its own field, not inherited from the manager.
    officeId: uuid('office_id').references(() => offices.id, { onDelete: 'set null' }),
    phone: text('phone'),
    email: text('email'),
    lastLoginAt: tstz('last_login_at'),
    // Seen by the person, everyone above them in the tree and admins; not in the directory.
    birthDate: date('birth_date', { mode: 'string' }),
    // Photo in file storage; the update time doubles as the cache-busting version in its URL.
    avatarKey: text('avatar_key'),
    avatarUpdatedAt: tstz('avatar_updated_at'),
    // WorkSchedule from packages/shared (days, hours, office/hybrid/remote); null = not filled in.
    workSchedule: jsonb('work_schedule').$type<WorkSchedule>(),
    // «Администратор»: every admin right; such a person keeps no settings of their own (users_admin_has_no_rights).
    isAdmin: boolean('is_admin').notNull().default(false),
    // The person's own admin rights (rights.ts): { right: true | false }; a missing right follows the department.
    adminRights: jsonb('admin_rights').$type<RightsMap>().notNull().default({}),
    taskVisibilityScope: jsonb('task_visibility_scope').$type<TaskVisibilityScope>(),
    // Null until the invite is accepted.
    passwordHash: text('password_hash'),
    totpSecretEnc: text('totp_secret_enc'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    // Last accepted TOTP time step, to reject code replay.
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    createdAt: createdAt(),
    updatedAt: tstz('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
    disabledAt: tstz('disabled_at'),
  },
  (t) => [
    uniqueIndex('users_single_owner').on(t.role).where(sql`role = 'owner'`),
    check('users_login_lowercase', sql`login = lower(login) AND length(login) > 0`),
    check('users_owner_is_admin', sql`role <> 'owner' OR is_admin`),
    check('users_totp_needs_secret', sql`NOT totp_enabled OR totp_secret_enc IS NOT NULL`),
    check('users_manager_not_self', sql`manager_id IS NULL OR manager_id <> id`),
    check('users_owner_has_no_manager', sql`role <> 'owner' OR manager_id IS NULL`),
    check('users_admin_rights_object', sql`jsonb_typeof(admin_rights) = 'object'`),
    check('users_admin_has_no_rights', sql`NOT is_admin OR admin_rights = '{}'::jsonb`),
    check('users_task_visibility_scope', sql`
      task_visibility_scope IS NULL OR (
        NOT is_admin AND role = 'member'
        AND admin_rights -> 'see_all_tasks' IS NOT DISTINCT FROM 'false'::jsonb
        AND jsonb_typeof(task_visibility_scope) = 'object'
        AND jsonb_typeof(task_visibility_scope -> 'unitIds') IS NOT DISTINCT FROM 'array'
        AND jsonb_typeof(task_visibility_scope -> 'officeIds') IS NOT DISTINCT FROM 'array'
      )
    `),
    index('users_manager_idx').on(t.managerId),
    index('users_unit_idx').on(t.unitId),
    index('users_office_idx').on(t.officeId),
    check('users_division_scope', sql`${t.divisionScope} IN ('unspecified', 'all', 'selected')`),
  ],
)

// Scope/list cardinality is additionally enforced by deferred constraint triggers in migration0016.
export const userDivisions = pgTable('user_divisions', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  divisionId: uuid('division_id').notNull().references(() => divisions.id, { onDelete: 'restrict' }),
}, (t) => [primaryKey({ columns: [t.userId, t.divisionId] }), index('user_divisions_division_idx').on(t.divisionId)])
export const unitDivisions = pgTable('unit_divisions', {
  unitId: uuid('unit_id').notNull().references(() => units.id, { onDelete: 'cascade' }),
  divisionId: uuid('division_id').notNull().references(() => divisions.id, { onDelete: 'restrict' }),
}, (t) => [primaryKey({ columns: [t.unitId, t.divisionId] }), index('unit_divisions_division_idx').on(t.divisionId)])
export const divisionOffices = pgTable('division_offices', {
  divisionId: uuid('division_id').notNull().references(() => divisions.id, { onDelete: 'restrict' }),
  officeId: uuid('office_id').notNull().references(() => offices.id, { onDelete: 'cascade' }),
}, (t) => [primaryKey({ columns: [t.divisionId, t.officeId] }), index('division_offices_office_idx').on(t.officeId)])

/** Role-in-the-company history: one row per value, the newest is users.job_title. */
export const userJobTitles = pgTable(
  'user_job_titles',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    // Null for the person's own entry at registration and for migrated data.
    changedBy: uuid('changed_by').references(() => users.id, { onDelete: 'set null' }),
    changedAt: tstz('changed_at').notNull().defaultNow(),
  },
  (t) => [index('user_job_titles_user_idx').on(t.userId, t.changedAt)],
)

export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    createdAt: createdAt(),
    usedAt: tstz('used_at'),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
)

/** Only the account's own authenticated recovery-email API may read or change this contact. */
export const recoveryEmails = pgTable('recovery_emails', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  email: text('email').notNull().unique(),
  verifiedAt: tstz('verified_at').notNull(),
}, (t) => [check('recovery_emails_normalized', sql`${t.email} = lower(btrim(${t.email})) AND length(${t.email}) BETWEEN 3 AND 254`)])

/** Token hashes only. Failed sends and replaced links remain counted by the persistent send limits. */
export const emailVerifications = pgTable('email_verifications', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  authFingerprint: text('auth_fingerprint').notNull(),
  ipHash: text('ip_hash'),
  createdAt: createdAt(),
  expiresAt: tstz('expires_at').notNull(),
  sentAt: tstz('sent_at'),
  usedAt: tstz('used_at'),
  invalidatedAt: tstz('invalidated_at'),
  failures: integer('failures').notNull().default(0),
}, (t) => [
  check('email_verifications_normalized', sql`${t.email} = lower(btrim(${t.email})) AND length(${t.email}) BETWEEN 3 AND 254`),
  check('email_verifications_failures', sql`${t.failures} BETWEEN 0 AND 5`),
  check('email_verifications_hash', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  index('email_verifications_user_created_idx').on(t.userId, t.createdAt),
  index('email_verifications_email_created_idx').on(t.email, t.createdAt),
  index('email_verifications_ip_created_idx').on(t.ipHash, t.createdAt),
])

/** Public reservations also count unknown addresses. No address or plaintext proof is persisted here. */
export const passwordRecoveryRequests = pgTable('password_recovery_requests', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  emailHash: text('email_hash').notNull(),
  ipHash: text('ip_hash'),
  createdAt: createdAt(),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').unique(),
  authFingerprint: text('auth_fingerprint'),
  verifiedAt: tstz('verified_at'),
  issuedAt: tstz('issued_at'),
  expiresAt: tstz('expires_at'),
  sentAt: tstz('sent_at'),
  usedAt: tstz('used_at'),
  invalidatedAt: tstz('invalidated_at'),
  failures: integer('failures').notNull().default(0),
}, (t) => [
  check('password_recovery_requests_hashes', sql`${t.emailHash} ~ '^[0-9a-f]{64}$' AND (${t.ipHash} IS NULL OR ${t.ipHash} ~ '^[0-9a-f]{64}$') AND (${t.tokenHash} IS NULL OR ${t.tokenHash} ~ '^[0-9a-f]{64}$')`),
  check('password_recovery_requests_failures', sql`${t.failures} BETWEEN 0 AND 5`),
  check('password_recovery_requests_proof', sql`(${t.tokenHash} IS NULL AND ${t.userId} IS NULL AND ${t.authFingerprint} IS NULL AND ${t.verifiedAt} IS NULL AND ${t.issuedAt} IS NULL AND ${t.expiresAt} IS NULL AND ${t.sentAt} IS NULL AND ${t.usedAt} IS NULL) OR (${t.tokenHash} IS NOT NULL AND ${t.userId} IS NOT NULL AND ${t.authFingerprint} IS NOT NULL AND ${t.verifiedAt} IS NOT NULL AND ${t.issuedAt} IS NOT NULL AND ${t.expiresAt} IS NOT NULL AND ${t.expiresAt} = ${t.issuedAt} + interval '30 minutes')`),
  index('password_recovery_requests_email_created_idx').on(t.emailHash, t.createdAt),
  index('password_recovery_requests_ip_created_idx').on(t.ipHash, t.createdAt),
  index('password_recovery_requests_user_idx').on(t.userId),
])

export type InviteKind = 'invite' | 'password'

/**
 * One-time links with a token in the address. `kind` 'invite' is the invitation (registration, and the one «Сбросить вход» gives);
 * 'password' is the link of «Новый пароль»: it works only while the account has a password and a code from the
 * app, and `failures` counts the wrong codes typed at it — the fifth burns the link.
 */
export const invites = pgTable(
  'invites',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: tstz('expires_at').notNull(),
    usedAt: tstz('used_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    kind: text('kind').$type<InviteKind>().notNull().default('invite'),
    failures: integer('failures').notNull().default(0),
  },
  (t) => [index('invites_user_idx').on(t.userId), check('invites_kind', sql`kind IN ('invite', 'password')`)],
)

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    createdAt: createdAt(),
    // Absolute expiry (created_at + 30 days); not extended by activity.
    expiresAt: tstz('expires_at').notNull(),
    lastSeenAt: tstz('last_seen_at').notNull().defaultNow(),
    // Null means an existing, absolute-lifetime legacy cookie. Set once when refresh credentials are issued.
    refreshStartedAt: tstz('refresh_started_at'),
    userAgent: text('user_agent'),
    ip: inet('ip'),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)],
)

/** A stable sessions.id owns every access/refresh generation. Used refresh hashes live until that family is revoked. */
export const webSessionTokens = pgTable('web_session_tokens', {
  id: id(),
  sessionId: uuid('session_id').notNull().references(() => sessions.id, { onDelete: 'cascade' }),
  generation: integer('generation').notNull(),
  refreshTokenHash: text('refresh_token_hash').notNull().unique(),
  accessTokenHash: text('access_token_hash').notNull().unique(),
  accessExpiresAt: tstz('access_expires_at').notNull(),
  createdAt: createdAt(),
  usedAt: tstz('used_at'),
}, (t) => [
  uniqueIndex('web_session_tokens_generation_idx').on(t.sessionId, t.generation),
  uniqueIndex('web_session_tokens_current_idx').on(t.sessionId).where(sql`${t.usedAt} IS NULL`),
  check('web_session_tokens_generation', sql`${t.generation} >= 0`),
  check('web_session_tokens_refresh_hash', sql`${t.refreshTokenHash} ~ '^[0-9a-f]{64}$'`),
  check('web_session_tokens_access_hash', sql`${t.accessTokenHash} ~ '^[0-9a-f]{64}$'`),
  check('web_session_tokens_access_lifetime', sql`${t.accessExpiresAt} > ${t.createdAt} AND ${t.accessExpiresAt} <= ${t.createdAt} + interval '15 minutes'`),
  check('web_session_tokens_used_at', sql`${t.usedAt} IS NULL OR ${t.usedAt} >= ${t.createdAt}`),
])

export const loginAttempts = pgTable(
  'login_attempts',
  {
    id: id(),
    login: text('login').notNull(),
    ip: inet('ip'),
    success: boolean('success').notNull(),
    at: tstz('at').notNull().defaultNow(),
  },
  (t) => [
    index('login_attempts_login_at_idx').on(t.login, t.at),
    index('login_attempts_ip_at_idx').on(t.ip, t.at),
  ],
)

// ---------- tasks ----------

export const tasks = pgTable(
  'tasks',
  {
    id: id(),
    // One level of nesting only; depth is enforced by the app.
    parentId: uuid('parent_id').references((): AnyPgColumn => tasks.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    authorId: uuid('author_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    responsibleId: uuid('responsible_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    visibility: text('visibility').$type<'legacy' | 'private' | 'open'>().notNull().default('legacy'),
    divisionScope: text('division_scope').$type<TaskDivisionScope>().notNull().default('unspecified'),
    divisionId: uuid('division_id').references(() => divisions.id, { onDelete: 'restrict' }),
    status: taskStatusEnum('status').notNull().default('new'),
    priority: priorityEnum('priority').notNull().default('medium'),
    // Due date is required, time optional; both are Moscow local time.
    dueDate: date('due_date', { mode: 'string' }).notNull(),
    dueTime: time('due_time'),
    startDate: date('start_date', { mode: 'string' }),
    requiresDocument: boolean('requires_document').notNull().default(false),
    requireResultComment: boolean('require_result_comment').notNull().default(false),
    resultComment: text('result_comment'),
    lastSubmittedAt: tstz('last_submitted_at'),
    cancelled: boolean('cancelled').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: tstz('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
    completedAt: tstz('completed_at'),
    // Acceptance: first opened by the responsible, taken into work, or declined with a reason.
    seenAt: tstz('seen_at'),
    startedAt: tstz('started_at'),
    declinedAt: tstz('declined_at'),
    declineComment: text('decline_comment'),
  },
  (t) => [
    // At most one not-done hot task per responsible; a declined one no longer holds the slot.
    uniqueIndex('tasks_one_hot_per_responsible')
      .on(t.responsibleId)
      .where(sql`priority = 'hot' AND status <> 'done' AND declined_at IS NULL`),
    index('tasks_responsible_idx').on(t.responsibleId),
    check('tasks_visibility', sql`visibility IN ('legacy','private','open')`),
    index('tasks_author_idx').on(t.authorId),
    index('tasks_parent_idx').on(t.parentId),
    index('tasks_status_idx').on(t.status),
    index('tasks_due_date_idx').on(t.dueDate),
    index('tasks_division_idx').on(t.divisionId),
    check('tasks_division_context', sql`(${t.divisionScope} IN ('unspecified', 'company') AND ${t.divisionId} IS NULL) OR (${t.divisionScope} = 'division' AND ${t.divisionId} IS NOT NULL)`),
    // Done tasks by completion, newest first («Долг» 16): the window of the list (done within 30 days) and the pages of the archive
    // past it (tasks/archive.ts, the same order and cursor). NULLS FIRST is what a plain ORDER BY … DESC means: the index serves it.
    // Created by migration 0015.
    index('tasks_done_completed_idx')
      .on(t.completedAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`status = 'done'`),
    check('tasks_cancelled_only_done', sql`NOT cancelled OR status = 'done'`),
    check('tasks_completed_at_iff_done', sql`(status = 'done') = (completed_at IS NOT NULL)`),
    check('tasks_not_own_parent', sql`parent_id IS NULL OR parent_id <> id`),
    check('tasks_title_not_blank', sql`length(btrim(title)) > 0`),
    check('tasks_declined_only_new', sql`declined_at IS NULL OR status = 'new'`),
    check('tasks_decline_has_reason', sql`(declined_at IS NULL) = (decline_comment IS NULL)`),
  ],
)

export const taskAdditionalResponsibles = pgTable('task_additional_responsibles', {
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
}, t => [primaryKey({ columns: [t.taskId, t.userId] }), index('task_additional_responsibles_user_idx').on(t.userId)])

export const taskProgressModes = pgTable('task_progress_modes', {
  changedAt: tstz('changed_at').notNull().defaultNow(),
  taskId: uuid('task_id').primaryKey().references(() => tasks.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull(),
})

export const taskProgressEntries = pgTable('task_progress_entries', {
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  date: date('progress_date').notNull(),
  percent: integer('percent').notNull(),
  recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
  recordedAt: tstz('recorded_at').notNull(),
}, t => [
  primaryKey({ columns: [t.taskId, t.date] }),
  index('task_progress_entries_date_idx').on(t.date),
  check('task_progress_entries_percent', sql`${t.percent} BETWEEN 0 AND 100`),
])

export const taskAudienceUnits = pgTable('task_audience_units', {
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  unitId: uuid('unit_id').notNull().references(() => units.id, { onDelete: 'restrict' }),
}, t => [primaryKey({ columns: [t.taskId, t.unitId] }), index('task_audience_units_unit_idx').on(t.unitId)])

export const taskAudienceOffices = pgTable('task_audience_offices', {
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  officeId: uuid('office_id').notNull().references(() => offices.id, { onDelete: 'restrict' }),
}, t => [primaryKey({ columns: [t.taskId, t.officeId] }), index('task_audience_offices_office_idx').on(t.officeId)])

export const taskCoexecutors = pgTable(
  'task_coexecutors',
  {
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    addedAt: tstz('added_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.userId] }),
    index('task_coexecutors_user_idx').on(t.userId),
  ],
)

/** Reserved membership storage; observers are not coexecutors. No existing memberships are copied here. */
export const taskObservers = pgTable(
  'task_observers',
  {
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    addedAt: tstz('added_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.userId] }),
    index('task_observers_user_idx').on(t.userId),
  ],
)

/** Minimal operational deletion receipt. No task title, description, messages or files. */
export const taskTombstones = pgTable('task_tombstones', {
  taskId: uuid('task_id').primaryKey(),
  operationId: uuid('operation_id').notNull(),
  requestedTaskId: uuid('requested_task_id').notNull(),
  removedBy: uuid('removed_by').references(() => users.id, { onDelete: 'set null' }),
  removedAt: tstz('removed_at').notNull().defaultNow(),
  confirmationDigest: text('confirmation_digest').notNull(),
}, (t) => [index('task_tombstones_operation_idx').on(t.operationId), index('task_tombstones_actor_idx').on(t.removedBy)])

/** Durable object cleanup. Claim commits before IO; token prevents an old worker acknowledging a newer claim. */
export const fileCleanupOutbox = pgTable('file_cleanup_outbox', {
  storageKey: text('storage_key').primaryKey(),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: tstz('next_attempt_at').notNull().defaultNow(),
  leaseUntil: tstz('lease_until'),
  leaseToken: uuid('lease_token'),
}, (t) => [index('file_cleanup_ready_idx').on(t.nextAttemptAt), check('file_cleanup_attempts', sql`${t.attempts} >= 0`),
  check('file_cleanup_lease_pair', sql`(${t.leaseToken} IS NULL) = (${t.leaseUntil} IS NULL)`)])

export const checklistItems = pgTable(
  'checklist_items',
  {
    id: id(),
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    text: text('text').notNull(),
    done: boolean('done').notNull().default(false),
    sort: integer('sort').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index('checklist_items_task_idx').on(t.taskId, t.sort)],
)

/** Task history; also the source for the "pulse" analytics (reopens, due changes, ...). */
export const taskEvents = pgTable(
  'task_events',
  {
    id: id(),
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    // Null for system events (e.g. overdue detection).
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'restrict' }),
    type: text('type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    at: tstz('at').notNull().defaultNow(),
  },
  (t) => [
    index('task_events_task_at_idx').on(t.taskId, t.at),
    index('task_events_type_at_idx').on(t.type, t.at),
  ],
)

/** Per-recipient attention, independent of notification readAt and the responsible's first view.
 * Event identity, task, reason and timestamp live in task_events; ACK addresses explicit event IDs.
 */
export const taskAttention = pgTable(
  'task_attention',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull().references(() => taskEvents.id, { onDelete: 'cascade' }),
    seenAt: tstz('seen_at'),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.eventId] }),
    index('task_attention_unseen_user_event_idx').on(t.userId, t.eventId).where(sql`seen_at IS NULL`),
    index('task_attention_event_idx').on(t.eventId),
  ],
)

export const dueChangeRequests = pgTable(
  'due_change_requests',
  {
    id: id(),
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    newDueDate: date('new_due_date', { mode: 'string' }).notNull(),
    newDueTime: time('new_due_time'),
    reason: text('reason').notNull(),
    state: dueRequestStateEnum('state').notNull().default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    decidedAt: tstz('decided_at'),
    createdAt: createdAt(),
  },
  (t) => [
    // One open request per task at a time.
    uniqueIndex('due_change_requests_one_pending').on(t.taskId).where(sql`state = 'pending'`),
    index('due_change_requests_state_idx').on(t.state),
    check(
      'due_change_requests_decision_consistent',
      sql`(state = 'pending') = (decided_at IS NULL) AND (state = 'pending') = (decided_by IS NULL)`,
    ),
  ],
)

/**
 * «Горит» for a task whose responsible already has a hot task from another author: that author
 * decides. Approved — the holder drops to «Высокий» and the task turns hot; rejected — the task gets
 * «Высокий»; cancelled — by the requester, or by itself when either task stops qualifying.
 */
export const hotRequests = pgTable(
  'hot_requests',
  {
    id: id(),
    // The task that wants «Горит».
    taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    // The responsible's hot task at the time of the request; its author answers.
    holderTaskId: uuid('holder_task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    requestedBy: uuid('requested_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    comment: text('comment'),
    state: text('state', { enum: ['pending', 'approved', 'rejected', 'cancelled'] }).notNull().default('pending'),
    // Null for a request that closed by itself.
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
    decidedAt: tstz('decided_at'),
    decisionComment: text('decision_comment'),
    createdAt: createdAt(),
  },
  (t) => [
    // One open request per task; several tasks may ask the same holder.
    uniqueIndex('hot_requests_one_pending').on(t.taskId).where(sql`state = 'pending'`),
    index('hot_requests_holder_idx').on(t.holderTaskId).where(sql`state = 'pending'`),
    check('hot_requests_not_self', sql`task_id <> holder_task_id`),
    check('hot_requests_decision_consistent', sql`(state = 'pending') = (decided_at IS NULL)`),
  ],
)

// ---------- chats & files ----------

/**
 * Group and direct chats; task chats and the general chat need no row. Never hard-deleted:
 * a deleted group keeps its history for an admin to restore. A direct chat is never closed or deleted.
 */
export const chats = pgTable(
  'chats',
  {
    id: id(),
    kind: text('kind', { enum: ['group', 'direct', 'summaries'] }).notNull(),
    // Required for a group, null for a direct chat (it shows the other person's name).
    title: text('title'),
    createdBy: uuid('created_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
    // Closed group: history only, nobody writes.
    closedAt: tstz('closed_at'),
    deletedAt: tstz('deleted_at'),
    deletedBy: uuid('deleted_by').references(() => users.id, { onDelete: 'restrict' }),
    // Direct chats only: the two user ids sorted and joined with ':', so a pair has one chat.
    directKey: text('direct_key').unique(),
  },
  (t) => [
    uniqueIndex('chats_summary_recipient_idx').on(t.createdBy).where(sql`kind = 'summaries'`),
    check('chats_title_by_kind', sql`(kind = 'group') = (title IS NOT NULL) AND (title IS NULL OR length(btrim(title)) > 0)`),
    check('chats_direct_key_by_kind', sql`(kind = 'direct') = (direct_key IS NOT NULL)`),
    check('chats_direct_stays_open', sql`kind = 'group' OR (closed_at IS NULL AND deleted_at IS NULL)`),
    check('chats_deleted_by_consistent', sql`(deleted_at IS NULL) = (deleted_by IS NULL)`),
  ],
)

/** Who is in a group or direct chat. A removed member keeps the row (removed_at); adding them back clears it. */
export const chatMembers = pgTable(
  'chat_members',
  {
    chatId: uuid('chat_id').notNull().references(() => chats.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    // Null for the creator's own row and the two people of a direct chat.
    addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
    addedAt: tstz('added_at').notNull().defaultNow(),
    removedAt: tstz('removed_at'),
  },
  (t) => [primaryKey({ columns: [t.chatId, t.userId] }), index('chat_members_user_idx').on(t.userId)],
)

export const messages = pgTable(
  'messages',
  {
    id: id(),
    // Both null = the single general chat; at most one of task_id and chat_id is set.
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    chatId: uuid('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
    // Null only for a system message (kind set), e.g. the weekly top five in the general chat.
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'restrict' }),
    body: text('body').notNull(),
    // Null = an ordinary message; MESSAGE_KINDS from packages/shared otherwise, with its data in payload.
    kind: text('kind').$type<MessageKind>(),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    // Written through an AI assistant: its name («Claude», «ChatGPT»); null when typed in the app.
    via: text('via'),
    createdAt: createdAt(),
    editedAt: tstz('edited_at'),
    deletedAt: tstz('deleted_at'),
  },
  (t) => [
    index('messages_task_created_idx').on(t.taskId, t.createdAt),
    index('messages_chat_created_idx').on(t.chatId, t.createdAt),
    uniqueIndex('messages_summary_period_idx').on(t.chatId, sql`(payload->>'period')`, sql`(payload->>'from')`).where(sql`kind = 'manager_summary'`),
    check('messages_summary_fields', sql`kind IS DISTINCT FROM 'manager_summary' OR
      (chat_id IS NOT NULL AND author_id IS NULL AND payload IS NOT NULL AND payload ?& ARRAY['period','from']
      AND (payload->>'period') IS NOT NULL AND (payload->>'period') IN ('week','month') AND (payload->>'from') IS NOT NULL)`),
    // The search in the chats of tasks (TaskService.search): trigrams of the text as the query is made — lower case, «ё» as «е» — for the
    // live messages of tasks. The query must spell the expression and the condition the same way, or the planner leaves the index alone.
    // Created by migration 0014 (it enables pg_trgm first).
    index('messages_task_search_idx')
      .using('gin', sql`replace(lower(${t.body}), 'ё', 'е') gin_trgm_ops`)
      .where(sql`task_id IS NOT NULL AND deleted_at IS NULL`),
    check('messages_author_or_system', sql`author_id IS NOT NULL OR kind IS NOT NULL`),
    check('messages_one_chat', sql`num_nonnulls(task_id, chat_id) <= 1`),
  ],
)

/** Per-user read marker; chat_key is a task id, a chat id or 'general'. */
export const chatReads = pgTable(
  'chat_reads',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    chatKey: text('chat_key').notNull(),
    lastReadAt: tstz('last_read_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.chatKey] })],
)

/** One durable checkpoint. Migration time is the first possible start for a new installation. */
export const managerSummaryClock = pgTable('manager_summary_clock', {
  id: integer('id').primaryKey(),
  lastCheckedAt: tstz('last_checked_at').notNull(),
}, t => [check('manager_summary_single_clock', sql`${t.id} = 1`)])

/** Frozen details disappear with their source task, even from old reports. */
export const managerSummaryTasks = pgTable('manager_summary_tasks', {
  messageId: uuid('message_id').notNull().references(() => messages.id, { onDelete: 'cascade' }),
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  position: integer('position').notNull(),
  snapshot: jsonb('snapshot').$type<ManagerSummaryTask>().notNull(),
}, t => [primaryKey({ columns: [t.messageId, t.taskId] }), index('manager_summary_tasks_source_idx').on(t.taskId)])

export const dailyReportDays = pgTable('daily_report_days', {
  id: id(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  date: date('report_date').notNull(),
  remindedAt: tstz('reminded_at').notNull(),
  shiftEndsAt: tstz('shift_ends_at'),
  reportId: uuid('report_id').unique(),
  messageId: uuid('message_id').unique(),
  version: integer('version').notNull().default(0),
  updatedAt: tstz('updated_at'),
  workedTasks: jsonb('worked_tasks').$type<DailyReportTaskRef[]>().notNull().default(sql`'[]'`),
  ownItemIds: uuid('own_item_ids').array().notNull().default(sql`'{}'`),
}, t => [
  uniqueIndex('daily_report_user_date_idx').on(t.userId, t.date),
  check('daily_report_response_fields', sql`(version = 0 AND report_id IS NULL AND message_id IS NULL AND updated_at IS NULL)
    OR (version > 0 AND report_id IS NOT NULL AND message_id IS NOT NULL AND updated_at IS NOT NULL)`),
])

/** An unchecked item keeps its task. A permanently deleted task leaves only its item's retry key. */
export const dailyReportOwnItems = pgTable('daily_report_own_items', {
  dayId: uuid('day_id').notNull().references(() => dailyReportDays.id, { onDelete: 'cascade' }),
  itemId: uuid('item_id').notNull(),
  taskId: uuid('task_id').unique().references(() => tasks.id, { onDelete: 'set null' }),
  title: text('title'),
  dueDate: date('due_date'),
  status: text('status').$type<DailyReportOwnItemInput['status']>(),
}, t => [
  primaryKey({ columns: [t.dayId, t.itemId] }),
  check('daily_report_own_item_status', sql`status IN ('active', 'completed')`),
  check('daily_report_own_item_live_fields', sql`task_id IS NULL OR (title IS NOT NULL AND due_date IS NOT NULL AND status IS NOT NULL)`),
])

/**
 * A file belongs to a task (e.g. the required document) or to a chat. A chat file is uploaded first
 * (chat_key set, message_id null) and joins its message on send; the message's chat decides who opens it.
 * Task files never carry a chat key, so "does this task have a document" stays unambiguous.
 */
export const attachments = pgTable(
  'attachments',
  {
    id: id(),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
    // Chat files: 'general', a task id or a chat id — the chat it was uploaded to.
    chatKey: text('chat_key'),
    storageKey: text('storage_key').notNull().unique(),
    fileName: text('file_name').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    mime: text('mime').notNull(),
    uploadedBy: uuid('uploaded_by').notNull().references(() => users.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('attachments_task_idx').on(t.taskId),
    index('attachments_message_idx').on(t.messageId),
    // Uploaded to a chat but never sent: swept after a while.
    index('attachments_unsent_idx').on(t.createdAt).where(sql`message_id IS NULL AND chat_key IS NOT NULL`),
    check(
      'attachments_one_owner',
      sql`(task_id IS NOT NULL AND message_id IS NULL AND chat_key IS NULL) OR (task_id IS NULL AND (message_id IS NOT NULL OR chat_key IS NOT NULL))`,
    ),
    check('attachments_size_non_negative', sql`size_bytes >= 0`),
  ],
)

// ---------- notifications ----------

export const notificationPrefs = pgTable(
  'notification_prefs',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    channel: notificationChannelEnum('channel').notNull(),
    mode: notificationModeEnum('mode').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.event, t.channel] })],
)

/** Admin-set defaults, used when a user has no row in notification_prefs. */
export const notificationDefaults = pgTable(
  'notification_defaults',
  {
    event: text('event').notNull(),
    channel: notificationChannelEnum('channel').notNull(),
    mode: notificationModeEnum('mode').notNull(),
  },
  (t) => [primaryKey({ columns: [t.event, t.channel] })],
)

/** In-app inbox and delivery outbox. */
export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    taskId: uuid('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    // A group or direct chat the notice is about (new messages there); null otherwise.
    chatId: uuid('chat_id').references(() => chats.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    // Optional idempotency key, e.g. 'due_reminder:<task>:1d', so schedulers can retry safely.
    dedupeKey: text('dedupe_key'),
    // The recipient's push setting when the row was made: instant goes out now, digest at 18:00.
    pushMode: notificationModeEnum('push_mode').notNull().default('instant'),
    createdAt: createdAt(),
    readAt: tstz('read_at'),
    // Push handled: sent, digested or not wanted. Null means the dispatcher still owes it.
    deliveredAt: tstz('delivered_at'),
    // The recipient's Telegram setting when the row was made; off unless Telegram is linked.
    telegramMode: notificationModeEnum('telegram_mode').notNull().default('off'),
    // Telegram handled: sent, digested or not wanted. Null means the Telegram sender still owes it.
    telegramDeliveredAt: tstz('telegram_delivered_at').defaultNow(),
  },
  (t) => [
    index('notifications_user_created_idx').on(t.userId, t.createdAt),
    index('notifications_unread_idx').on(t.userId).where(sql`read_at IS NULL`),
    index('notifications_undelivered_idx').on(t.createdAt).where(sql`delivered_at IS NULL`),
    index('notifications_telegram_owed_idx').on(t.createdAt).where(sql`telegram_delivered_at IS NULL`),
    uniqueIndex('notifications_user_dedupe').on(t.userId, t.dedupeKey),
  ],
)

export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('push_subscriptions_user_idx').on(t.userId)],
)

export const telegramLinks = pgTable('telegram_links', {
  userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  chatId: bigint('chat_id', { mode: 'number' }).notNull().unique(),
  linkedAt: tstz('linked_at').notNull().defaultNow(),
})

export const telegramLinkCodes = pgTable(
  'telegram_link_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: tstz('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('telegram_link_codes_user_idx').on(t.userId)],
)

// ---------- colleague poll ----------

/**
 * Wednesday's poll «самый продуктивный на этой неделе», one per Mon–Fri week; closed by the top five.
 * Anonymous even for admins: who voted and how many votes each candidate has are kept apart, and
 * nothing ties a vote to a person — no candidate or time next to the voter.
 */
export const colleaguePolls = pgTable(
  'colleague_polls',
  {
    id: id(),
    // Monday of the week, YYYY-MM-DD.
    weekFrom: date('week_from', { mode: 'string' }).notNull().unique(),
    openedAt: tstz('opened_at').notNull().defaultNow(),
    closedAt: tstz('closed_at'),
    // Set on closing; null when nobody voted.
    winnerId: uuid('winner_id').references(() => users.id, { onDelete: 'restrict' }),
  },
  () => [check('colleague_polls_winner_when_closed', sql`winner_id IS NULL OR closed_at IS NOT NULL`)],
)

/** Who has voted, nothing else: the primary key is the one-vote rule. */
export const colleaguePollVoters = pgTable(
  'colleague_poll_voters',
  {
    pollId: uuid('poll_id').notNull().references(() => colleaguePolls.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.pollId, t.userId] })],
)

/**
 * Votes per candidate. A vote updates every row of its poll in the voter's transaction (+1 on one,
 * +0 on the rest), so the rows' system columns (xmin) can't single out the candidate it went to.
 */
export const colleaguePollTally = pgTable(
  'colleague_poll_tally',
  {
    pollId: uuid('poll_id').notNull().references(() => colleaguePolls.id, { onDelete: 'cascade' }),
    candidateId: uuid('candidate_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    votes: integer('votes').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pollId, t.candidateId] }), check('colleague_poll_tally_votes_non_negative', sql`votes >= 0`)],
)

// ---------- MCP ----------

export const colleaguePollDirectionTally = pgTable('colleague_poll_direction_tally', {
  pollId: uuid('poll_id').notNull().references(() => colleaguePolls.id, { onDelete: 'cascade' }),
  directionId: uuid('direction_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  candidateId: uuid('candidate_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
  votes: integer('votes').notNull().default(0),
}, t => [primaryKey({ columns: [t.pollId, t.directionId, t.candidateId] }), check('colleague_direction_votes_non_negative', sql`votes >= 0`)])

export const weeklyRatingPublications = pgTable('weekly_rating_publications', {
  weekFrom: date('week_from', { mode: 'string' }).notNull(),
  audienceKey: text('audience_key').notNull(),
  publishedAt: tstz('published_at').notNull(),
  payload: jsonb('payload').$type<TopFivePayload>().notNull(),
}, t => [primaryKey({ columns: [t.weekFrom, t.audienceKey] })])

export const mcpKeys = pgTable(
  'mcp_keys',
  {
    id: id(),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    keyHash: text('key_hash').notNull().unique(),
    label: text('label').notNull(),
    createdAt: createdAt(),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [index('mcp_keys_user_idx').on(t.userId)],
)

// OAuth 2.1 server for AI assistants (claude.ai, ChatGPT): only hashes of codes and tokens are stored.

export const oauthClients = pgTable('oauth_clients', {
  id: id(),
  /** Public identifier handed out at registration (random, not the row id). */
  clientId: text('client_id').notNull().unique(),
  /** client_name from the registration metadata («Claude»). */
  name: text('name').notNull(),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  /** The whole registration document as sent. */
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
})

export const oauthRequests = pgTable('oauth_requests', {
  id: id(),
  clientId: uuid('client_id').notNull().references(() => oauthClients.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  state: text('state'),
  codeChallenge: text('code_challenge').notNull(),
  scope: text('scope'),
  resource: text('resource'),
  createdAt: createdAt(),
  expiresAt: tstz('expires_at').notNull(),
  decidedAt: tstz('decided_at'),
})

export const oauthCodes = pgTable('oauth_codes', {
  id: id(),
  codeHash: text('code_hash').notNull().unique(),
  clientId: uuid('client_id').notNull().references(() => oauthClients.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  scope: text('scope'),
  createdAt: createdAt(),
  expiresAt: tstz('expires_at').notNull(),
  usedAt: tstz('used_at'),
})

export const oauthTokens = pgTable(
  'oauth_tokens',
  {
    id: id(),
    tokenHash: text('token_hash').notNull().unique(),
    kind: text('kind', { enum: ['access', 'refresh'] }).notNull(),
    clientId: uuid('client_id').notNull().references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope'),
    /** When the person approved the connection; kept across refresh rotation. */
    authorizedAt: tstz('authorized_at').notNull().defaultNow(),
    createdAt: createdAt(),
    expiresAt: tstz('expires_at').notNull(),
    revokedAt: tstz('revoked_at'),
    lastUsedAt: tstz('last_used_at'),
  },
  (t) => [index('oauth_tokens_user_client_idx').on(t.userId, t.clientId)],
)

/**
 * Safe retries of AI assistant writes (MCP `request_id`): the first call with a key stores its result, a repeat
 * within24h gets the full answer; later a minimal executed receipt retains the key until account removal.
 * executedAt/taskIds are written in the operational transaction, independently of the late result finalizer.
 */
export const mcpRequests = pgTable(
  'mcp_requests',
  {
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    tool: text('tool').notNull(),
    result: jsonb('result').$type<Record<string, unknown>>(),
    executedAt: tstz('executed_at'),
    taskIds: uuid('task_ids').array().notNull().default([]),
    /** A content-free executed receipt is retained until account removal, beyond ordinary24h replay expiry. */
    redactedAt: tstz('redacted_at'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] }), index('mcp_requests_created_idx').on(t.createdAt)],
)

/**
 * The admin journal: every change to people, rights, departments, offices and others' groups — who, when, what
 * it was and what it became (admin.ts, JournalEntryDto). Append-only: triggers in 0011 refuse UPDATE, DELETE and
 * TRUNCATE. No foreign keys: names are kept as they were, so the journal outlives what it speaks about.
 */
export const adminJournal = pgTable(
  'admin_journal',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    at: timestamp('at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    actorId: uuid('actor_id'),
    actorName: text('actor_name').notNull(),
    /** Transport provenance only; null for web and historical records. Never part of the legal basis or profile diff. */
    via: text('via'),
    action: text('action').notNull(),
    targetKind: text('target_kind').notNull(),
    targetId: uuid('target_id'),
    targetName: text('target_name').notNull().default(''),
    before: jsonb('before').$type<Record<string, unknown>>(),
    after: jsonb('after').$type<Record<string, unknown>>(),
    // What allowed it: «право 6», «по структуре», «собственник».
    basis: text('basis').notNull(),
  },
  (t) => [
    check('admin_journal_target_kind', sql`target_kind IN ('user', 'unit', 'office', 'division', 'chat', 'system')`),
    index('admin_journal_target_idx').on(t.targetKind, t.targetId, t.id.desc()),
    index('admin_journal_actor_idx').on(t.actorId, t.id.desc()),
  ],
)

// ---------- the first-entry overview (wave D) ----------

/**
 * Where a person is with the first-entry overview (packages/shared/src/model/onboarding.ts). The row appears at their very first
 * entry while HELP_TOURS is on. No row: the person worked before it was switched on, and the welcome never comes by itself.
 */
export const userOnboarding = pgTable(
  'user_onboarding',
  {
    userId: uuid('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
    status: text('status').$type<OnboardingStatus>().notNull(),
    // The step an interrupted overview goes on from.
    stepId: text('step_id'),
    // «Позже»: the welcome waits until then.
    offerAfter: tstz('offer_after'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  () => [
    check('user_onboarding_status', sql`status IN ('offered', 'deferred', 'in_progress', 'paused', 'completed', 'skipped')`),
  ],
)

// ---------- row types ----------

export type Position = typeof positions.$inferSelect
export type NewPosition = typeof positions.$inferInsert
export type Unit = typeof units.$inferSelect
export type NewUnit = typeof units.$inferInsert
export type Office = typeof offices.$inferSelect
export type AdminJournalRow = typeof adminJournal.$inferSelect
export type User = typeof users.$inferSelect
export type NewUser = typeof users.$inferInsert
export type RecoveryCode = typeof recoveryCodes.$inferSelect
export type Invite = typeof invites.$inferSelect
export type Session = typeof sessions.$inferSelect
export type LoginAttempt = typeof loginAttempts.$inferSelect
export type Task = typeof tasks.$inferSelect
export type NewTask = typeof tasks.$inferInsert
export type TaskCoexecutor = typeof taskCoexecutors.$inferSelect
export type TaskObserver = typeof taskObservers.$inferSelect
export type TaskAttention = typeof taskAttention.$inferSelect
export type NewTaskAttention = typeof taskAttention.$inferInsert
export type ChecklistItem = typeof checklistItems.$inferSelect
export type TaskEvent = typeof taskEvents.$inferSelect
export type NewTaskEvent = typeof taskEvents.$inferInsert
export type DueChangeRequest = typeof dueChangeRequests.$inferSelect
export type HotRequest = typeof hotRequests.$inferSelect
export type Chat = typeof chats.$inferSelect
export type ChatMember = typeof chatMembers.$inferSelect
export type Message = typeof messages.$inferSelect
export type ChatRead = typeof chatReads.$inferSelect
export type ColleaguePoll = typeof colleaguePolls.$inferSelect
export type UserJobTitle = typeof userJobTitles.$inferSelect
export type Attachment = typeof attachments.$inferSelect
export type NotificationPref = typeof notificationPrefs.$inferSelect
export type NotificationDefault = typeof notificationDefaults.$inferSelect
export type Notification = typeof notifications.$inferSelect
export type NewNotification = typeof notifications.$inferInsert
export type PushSubscription = typeof pushSubscriptions.$inferSelect

/** Private scheduling: never projected into a task, its history, chats or workspace. */
export const taskReminders = pgTable('task_reminders', {
  id: id(),
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  remindAt: tstz('remind_at').notNull(),
  comment: text('comment'),
  state: text('state').$type<'pending' | 'triggered' | 'cancelled'>().notNull().default('pending'),
  createdAt: createdAt(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
  firedAt: tstz('fired_at'),
  cancelledReason: text('cancelled_reason'),
  deliveryCancelledAt: tstz('delivery_cancelled_at'),
}, t => [
  uniqueIndex('task_reminders_one_pending').on(t.taskId, t.userId).where(sql`state = 'pending'`),
  index('task_reminders_due_idx').on(t.remindAt, t.id).where(sql`state = 'pending'`),
  index('task_reminders_user_idx').on(t.userId, t.remindAt, t.id),
  index('task_reminders_task_idx').on(t.taskId),
  check('task_reminders_state_check', sql`${t.state} IN ('pending','triggered','cancelled')`),
  check('task_reminders_comment_length', sql`${t.comment} IS NULL OR length(${t.comment}) <= 2000`),
])
export type TaskReminder = typeof taskReminders.$inferSelect

/** One durable delivery per subscribed device, so a partial success never retries successful devices. */
export const taskReminderPushes = pgTable('task_reminder_pushes', {
  id: id(),
  reminderId: uuid('reminder_id').notNull().references(() => taskReminders.id, { onDelete: 'cascade' }),
  notificationId: uuid('notification_id').notNull().references(() => notifications.id, { onDelete: 'cascade' }),
  subscriptionId: uuid('subscription_id').notNull().references(() => pushSubscriptions.id, { onDelete: 'cascade' }),
  state: text('state').$type<'queued' | 'sending' | 'sent' | 'skipped'>().notNull().default('queued'),
  attempts: integer('attempts').notNull().default(0),
  retryAt: tstz('retry_at').notNull().defaultNow(),
  leaseUntil: tstz('lease_until'),
  createdAt: createdAt(),
  finishedAt: tstz('finished_at'),
}, t => [
  uniqueIndex('task_reminder_pushes_device').on(t.notificationId, t.subscriptionId),
  index('task_reminder_pushes_reminder_idx').on(t.reminderId),
  index('task_reminder_pushes_subscription_idx').on(t.subscriptionId),
  index('task_reminder_pushes_due').on(t.retryAt).where(sql`state IN ('queued','sending')`),
  check('task_reminder_pushes_state_check', sql`${t.state} IN ('queued','sending','sent','skipped')`),
])
export type TelegramLink = typeof telegramLinks.$inferSelect
export type TelegramLinkCode = typeof telegramLinkCodes.$inferSelect
export type McpKey = typeof mcpKeys.$inferSelect
export type McpRequest = typeof mcpRequests.$inferSelect

export type Role = (typeof roleEnum.enumValues)[number]
export type TaskStatus = (typeof taskStatusEnum.enumValues)[number]
export type Priority = (typeof priorityEnum.enumValues)[number]
export type NotificationMode = (typeof notificationModeEnum.enumValues)[number]
export type NotificationChannel = (typeof notificationChannelEnum.enumValues)[number]
export type DueRequestState = (typeof dueRequestStateEnum.enumValues)[number]
