import {
  accountActionMessage,
  canMoveUnder,
  canSeeBirthDate,
  buildOrg,
  checkAccountAction,
  checkRightsChange,
  hasRight,
  parseRightsMap,
  parseTaskVisibilityScope,
  RIGHTS_CHANGE_MESSAGES,
  EmployeeDivisions,
  type AdminRight,
  type CreateUserInput,
  type CreateUserResponse,
  type EmployeeCardDto,
  type InviteLinkResponse,
  type RightsChangeTarget,
  type UpdateMyContactsInput,
  type UpdateUserInput,
  type UserDto,
  type WorkSchedule,
} from '@task-manager/shared/model'
import { desc, eq } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { units, userJobTitles, users, type User } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { ServiceActor } from '../rights/service-actor'
import { accountTargetOf, assertUnitMoveAllowed, currentActor, forbidden, holderOf } from '../admin/guards'
import { basisOf, basisOfAll, journalActor, officeNameOf, record, rightBasis, unitNameOf, userNameOf, type Basis } from '../admin/journal'
import {
  assertReferences,
  closeAllEntrances,
  createUserWithInvite,
  findUserById,
  loadDirectory,
  lockActiveAdmins,
  placeGone,
  resetAccessInTransaction,
  loadUserDto,
  type Tx,
} from '../auth/service'
import { createPasswordLink, hasSignIn, NO_SIGN_IN_MESSAGE } from '../auth/password-link'
import { loadOrg, loadUserDtoFor, projectDirectory } from '../org/org'
import { lockAllUsers, lockStructure } from '../org/locks'
import { cancelUserReminders } from '../task-reminders/lifecycle'
import { assertHeadInvariant, setEmployeeDivisions } from '../structure/guards'
import { recordMcpExecution } from '../../mcp/execution'
export { lockAllUsers } from '../org/locks'

interface LinkOptions {
  publicUrl: string
}

/**
 * Locks every user row (in id order, like lockActiveAdmins) so concurrent moves, demotions and
 * disables are serialised; the tree read afterwards cannot change under the caller.
 */

async function loadTarget(db: Db | Tx, id: string): Promise<User> {
  const user = await findUserById(db, id)
  if (!user) throw apiError(404, 'not_found')
  return user
}

const fullNameOf = (user: Pick<User, 'firstName' | 'lastName'>) => `${user.firstName} ${user.lastName}`

// ---------- card ----------

export async function loadEmployeeCard(db: Db | Tx, viewer: ServiceActor, id: string): Promise<EmployeeCardDto> {
  if ('$client' in db) return db.transaction(async tx => {
    await lockStructure(tx, 'read')
    return loadEmployeeCard(tx, await currentActor(tx, viewer), id)
  })
  const target = await loadTarget(db, id)
  const directory = await loadDirectory(db)
  const org = buildOrg(directory.users)
  const projected = projectDirectory(directory, viewer.id, org)
  // The directory is ordered active first, then by name: direct reports keep that order.
  const reports = new Set(org.reportsOf(target.id))
  const seesBirthDate = canSeeBirthDate(org, viewer, target.id)
  const history = await db
    .select()
    .from(userJobTitles)
    .where(eq(userJobTitles.userId, target.id))
    .orderBy(desc(userJobTitles.changedAt), desc(userJobTitles.id))
  return {
    user: projected.users.find(user => user.id === target.id)!,
    jobTitleHistory: history.map((row) => ({ title: row.title, changedAt: row.changedAt.toISOString(), changedBy: row.changedBy })),
    reportIds: projected.users.filter(user => reports.has(user.id) && user.managerId === target.id).map(user => user.id),
    birthDate: seesBirthDate ? target.birthDate : null,
    canSeeBirthDate: seesBirthDate,
    signInSet: hasSignIn(target),
  }
}

// ---------- invite ----------

/** Someone who does not exist yet, as the rules about rights see a new person: none held, not an administrator. */
const NEWCOMER: RightsChangeTarget = { id: '', role: 'member', isAdmin: false, rights: [] }

/**
 * Who may invite, and under whom, by the actor's rights and the tree as `conn` sees them. Right 1 invites into any branch; a manager
 * with active people under them keeps inviting under themselves without it. «Администратор» only by an administrator (decision 2: the
 * same rule as for PATCH isAdmin). Right 2 picks any active manager; without it the invitee goes under the inviter whatever the form says.
 */
async function inviteRules(
  conn: Db | Tx,
  actor: ServiceActor,
  input: CreateUserInput,
): Promise<{ hasActiveReports: boolean; picks: boolean; managerId: string }> {
  const org = await loadOrg(conn)
  const hasActiveReports = org.reportsOf(actor.id).some((id) => org.isActive(id))
  if (!hasRight(actor, 'invite') && !hasActiveReports) {
    throw apiError(403, 'cannot_invite', { message: 'Приглашать могут сотрудники с правом «Приглашать» и руководители с подчинёнными' })
  }
  if (input.isAdmin) {
    const refused = checkRightsChange(actor, NEWCOMER, { admin: true })
    if (refused) throw forbidden(RIGHTS_CHANGE_MESSAGES[refused])
  }
  const picks = hasRight(actor, 'set_structure')
  let managerId = actor.id
  if (picks) {
    if (!input.managerId) throw apiError(400, 'validation', { message: 'Выберите руководителя' })
    if (!org.has(input.managerId) || !org.isActive(input.managerId)) {
      throw apiError(400, 'validation', { message: 'Руководитель не найден или отключён' })
    }
    managerId = input.managerId
  }
  return { hasActiveReports, picks, managerId }
}

export async function inviteUser(
  db: Db,
  actor: ServiceActor,
  input: CreateUserInput,
  options: LinkOptions,
): Promise<CreateUserResponse> {
  const { hasActiveReports, picks, managerId } = await inviteRules(db, actor, input)
  await assertReferences(db, input)
  // A department that grants rights hands them to whoever joins it: only rights the inviter holds themselves.
  await assertUnitMoveAllowed(db, actor, { role: 'member', isAdmin: input.isAdmin, adminRights: {} }, null, input.unitId)

  const basis = basisOfAll([
    actor.role === 'owner' ? 'owner' : hasActiveReports ? 'tree' : 'invite',
    ...(picks && managerId !== actor.id ? (['set_structure'] as const) : []),
    ...(input.isAdmin ? (['grant_rights'] as const) : []),
  ])
  try {
    return await createUserWithInvite(
      db,
      {
        login: input.login,
        firstName: input.firstName,
        lastName: input.lastName,
        positionId: input.positionId,
        unitId: input.unitId,
        officeId: input.officeId,
        managerId,
        jobTitle: input.jobTitle,
        isAdmin: input.isAdmin,
        role: 'member',
      },
      {
        createdBy: actor.id,
        publicUrl: options.publicUrl,
        // Every user row first, as in everything else that changes people and places: the new row takes its department, office and
        // manager, and deleting a department takes the users and then the department — the other way round is a deadlock. Then the
        // rules once more, with the rights and the tree as they are under the locks: while this waited, the inviter may have been
        // blocked (currentActor: 401) or lost the right, the chosen manager blocked (review R1: an invitee under a blocked manager).
        before: async (tx) => {
          await lockAllUsers(tx)
          const me = await currentActor(tx, actor)
          const now = await inviteRules(tx, me, input)
          await assertUnitMoveAllowed(tx, me, { role: 'member', isAdmin: input.isAdmin, adminRights: {} }, null, input.unitId)
          if (now.managerId !== managerId) {
            throw apiError(409, 'conflict', { message: 'Пока приглашение отправлялось, права изменились — отправьте его ещё раз' })
          }
        },
        inTransaction: async (tx, user) => {
          const placement = EmployeeDivisions.parse({ divisionScope: input.divisionScope ?? 'unspecified', divisionIds: input.divisionIds ?? [] })
          await setEmployeeDivisions(tx, user.id, placement)
          await assertHeadInvariant(tx)
          await record(tx, {
            actor: await journalActor(tx, actor.id),
            action: 'user_invited',
            target: { kind: 'user', id: user.id, name: fullNameOf(user) },
            after: {
              login: user.login,
              firstName: user.firstName,
              lastName: user.lastName,
              managerName: await userNameOf(tx, managerId),
              unitName: await unitNameOf(tx, user.unitId),
              officeName: await officeNameOf(tx, user.officeId),
              isAdmin: user.isAdmin,
              ...placement,
            },
            basis,
          })
        },
      },
    )
  } catch (error) {
    throw placeGone(error) ?? error
  }
}

// ---------- update ----------

const OWNER_CARD = 'Карточку собственника правит только он сам'
const OWN_CARD = 'Свою карточку правит руководитель или тот, у кого есть право на это'
const PROFILE_REFUSAL = 'Имя и роль правит руководитель сотрудника или тот, у кого есть право «Менять имя и роль»'
const DATED_REFUSAL = 'День рождения и график правит сам сотрудник, его руководитель или тот, у кого есть право «Менять имя и роль»'
const PLACEMENT_REFUSAL = 'Руководителя, отдел и офис меняет руководитель сотрудника или тот, у кого есть право «Менять руководителя, отдел и офис»'
const MOVE_INTO_OWN_BRANCH = 'Перевести человека к себе или в свою ветку может только администратор'

/** The same schedule, whatever the key order of the stored json. */
const sameSchedule = (a: WorkSchedule | null, b: WorkSchedule | null) =>
  a === null || b === null ? a === b : a.from === b.from && a.to === b.to && a.format === b.format && a.days.join() === b.days.join()

/**
 * The fields of the card (decision 5): name, job title, birthday, schedule — right 3 or someone above; manager, department,
 * office — right 2 or someone above (a manager moves people only inside their own branch, right 2 anywhere);
 * «Администратор» — checkRightsChange. The owner's card is the owner's alone. Every change to someone else's card
 * lands in the admin journal in the same transaction.
 */
export async function updateUser(db: Db, actor: ServiceActor, id: string, input: UpdateUserInput): Promise<UserDto> {
  const touchesProfile =
    input.firstName !== undefined || input.lastName !== undefined || input.jobTitle !== undefined || input.positionId !== undefined
  // The birthday and the work schedule follow the card rule, except that the person may always set their own.
  const touchesDated = input.birthDate !== undefined || input.workSchedule !== undefined
  const touchesPlacement = input.managerId !== undefined || input.unitId !== undefined || input.officeId !== undefined || input.divisionScope !== undefined || input.divisionIds !== undefined
  await assertReferences(db, input)

  try {
    const updated = await db.transaction(async (tx) => {
      await lockAllUsers(tx)
      // The rights the actor holds now, not those of the request's start: this is where rights are handed out.
      const me = await currentActor(tx, actor)
      const current = await loadTarget(tx, id)
      const org = await loadOrg(tx)
      const self = current.id === me.id

      if (current.role === 'owner' && !self && (touchesProfile || touchesDated || touchesPlacement)) throw forbidden(OWNER_CARD)
      // Nobody edits their own card except the owner, who has nobody above.
      if (self && (touchesProfile || touchesPlacement) && me.id !== org.ownerId) throw forbidden(OWN_CARD)

      // What lets the actor into someone else's card, field group by field group: the owner's word, the tree, or the right.
      const powers: Basis[] = []
      const above = !self && org.isBelow(current.id, me.id)
      const need = (right: AdminRight, refusal: string, byTree = above): void => {
        if (self) return
        if (me.role === 'owner') powers.push('owner')
        else if (byTree) powers.push('tree')
        else if (hasRight(me, right)) powers.push(right)
        else throw forbidden(refusal)
      }
      if (touchesProfile) need('edit_profile', PROFILE_REFUSAL)
      if (touchesDated) need('edit_profile', DATED_REFUSAL)
      if (input.unitId !== undefined || input.officeId !== undefined || input.divisionScope !== undefined || input.divisionIds !== undefined) need('set_structure', PLACEMENT_REFUSAL)
      if (input.managerId !== undefined) {
        const moves = input.managerId !== org.managerOf(current.id)
        if (self || !moves) {
          // The owner on their own card, or the same manager again: a field of the placement like the department.
          need('set_structure', PLACEMENT_REFUSAL)
        } else {
          // One rule for the screen and the server (org-tree.ts), read on the tree the locks hold: someone above moves
          // people inside their own branch; right 2 anywhere — but a person from outside does not go under the actor or
          // into the actor's branch, unless the actor is an administrator or the owner (that would hand them the
          // person's tasks, pulse and card).
          if (!canMoveUnder(org, me, current.id, input.managerId)) {
            throw forbidden(
              hasRight(me, 'set_structure')
                ? MOVE_INTO_OWN_BRANCH
                : above
                  ? 'Перевести можно только внутри своей ветки'
                  : PLACEMENT_REFUSAL,
            )
          }
          const inOwnBranch = input.managerId === me.id || org.isBelow(input.managerId, me.id)
          powers.push(me.role === 'owner' ? 'owner' : above && inOwnBranch ? 'tree' : 'set_structure')
        }
      }

      const patch: Partial<Pick<User, 'birthDate' | 'workSchedule' | 'firstName' | 'lastName' | 'positionId' | 'unitId' | 'officeId' | 'isAdmin' | 'adminRights' | 'taskVisibilityScope' | 'jobTitle' | 'managerId' | 'isDirectionRoot'>> = {}
      const before: Record<string, unknown> = {}
      const after: Record<string, unknown> = {}
      const note = (values: Record<string, [unknown, unknown]>) => {
        for (const [key, [from, to]] of Object.entries(values)) {
          before[key] = from
          after[key] = to
        }
      }
      if (input.firstName !== undefined && input.firstName !== current.firstName) {
        patch.firstName = input.firstName
        note({ firstName: [current.firstName, input.firstName] })
      }
      if (input.isDirectionRoot !== undefined) {
        if (me.role !== 'owner' && !me.isAdmin) throw forbidden('Направления настраивает собственник или администратор')
        if (current.isDirectionRoot !== input.isDirectionRoot) {
          patch.isDirectionRoot = input.isDirectionRoot
          note({ isDirectionRoot: [current.isDirectionRoot, input.isDirectionRoot] })
          powers.push(me.role === 'owner' ? 'owner' : 'admin')
        }
      }
      if (input.lastName !== undefined && input.lastName !== current.lastName) {
        patch.lastName = input.lastName
        note({ lastName: [current.lastName, input.lastName] })
      }
      if (input.jobTitle !== undefined && input.jobTitle !== current.jobTitle) {
        patch.jobTitle = input.jobTitle
        note({ jobTitle: [current.jobTitle, input.jobTitle] })
      }
      if (input.positionId !== undefined && input.positionId !== current.positionId) {
        patch.positionId = input.positionId
        note({ positionId: [current.positionId, input.positionId] })
      }
      if (input.birthDate !== undefined && input.birthDate !== current.birthDate) {
        patch.birthDate = input.birthDate
        // The journal is read by right 10, the birthday only by right 3 and those above: it says whether there is one, never which.
        note({ birthDate: [current.birthDate === null ? null : 'set', input.birthDate === null ? null : 'set'] })
      }
      if (input.workSchedule !== undefined && !sameSchedule(input.workSchedule, current.workSchedule)) {
        patch.workSchedule = input.workSchedule
        note({ workSchedule: [current.workSchedule, input.workSchedule] })
      }

      const oldManagerId = org.managerOf(current.id)
      if (input.managerId !== undefined && input.managerId !== oldManagerId) {
        if (current.role === 'owner') throw forbidden('Собственника нельзя переподчинить')
        if (!org.has(input.managerId) || !org.isActive(input.managerId)) {
          throw apiError(400, 'validation', { message: 'Руководитель не найден или отключён' })
        }
        if (org.wouldCycle(current.id, input.managerId)) {
          throw apiError(409, 'manager_cycle', { message: 'Нельзя подчинить человека себе или своему подчинённому' })
        }
        patch.managerId = input.managerId
        note({
          managerId: [oldManagerId, input.managerId],
          managerName: [await userNameOf(tx, oldManagerId), await userNameOf(tx, input.managerId)],
        })
      }
      if (input.unitId !== undefined && input.unitId !== current.unitId) {
        await assertUnitMoveAllowed(tx, me, current, current.unitId, input.unitId)
        patch.unitId = input.unitId
        note({
          unitId: [current.unitId, input.unitId],
          unitName: [await unitNameOf(tx, current.unitId), await unitNameOf(tx, input.unitId)],
        })
      }
      if (input.officeId !== undefined && input.officeId !== current.officeId) {
        patch.officeId = input.officeId
        note({
          officeId: [current.officeId, input.officeId],
          officeName: [await officeNameOf(tx, current.officeId), await officeNameOf(tx, input.officeId)],
        })
      }

      // Only the owner changes «Администратор». A repeated value is not a rights change: forms may send it with profile fields.
      // Compare with the fresh target under the locks, so a concurrent toggle never turns into an unchecked assignment.
      let adminChanged = false
      if (input.isAdmin !== undefined && input.isAdmin !== current.isAdmin) {
        const refused = checkRightsChange(me, await holderOf(tx, current), { admin: input.isAdmin })
        const stepsDown = input.isAdmin === false && current.isAdmin
        // The last administrator who steps down is told that, not that «own rights are not changed».
        if (refused && !(refused === 'own' && stepsDown)) throw forbidden(RIGHTS_CHANGE_MESSAGES[refused])
        if (stepsDown) {
          if (current.role === 'owner') throw forbidden('Собственник всегда остаётся администратором')
          const admins = await lockActiveAdmins(tx)
          if (!current.disabledAt && !admins.some((admin) => admin.id !== current.id)) {
            throw apiError(409, 'last_admin', { message: 'Нельзя снять последнего администратора' })
          }
          if (refused) throw forbidden(RIGHTS_CHANGE_MESSAGES[refused])
        }
        if (input.isAdmin !== current.isAdmin) {
          patch.isAdmin = input.isAdmin
          // An administrator holds every right and keeps no settings of their own (a CHECK of the table says so).
          if (input.isAdmin) {
            patch.adminRights = {}
            patch.taskVisibilityScope = null
          }
          adminChanged = true
        }
      }

      if (input.divisionScope !== undefined || input.divisionIds !== undefined) {
        const previous = await loadUserDto(tx, current)
        const placement = EmployeeDivisions.parse(input)
        await setEmployeeDivisions(tx, current.id, placement)
        if (previous.divisionScope !== placement.divisionScope || [...previous.divisionIds].sort().join() !== [...placement.divisionIds].sort().join()) {
          note({ divisionScope: [previous.divisionScope, placement.divisionScope], divisionIds: [previous.divisionIds, placement.divisionIds] })
        }
      }
      const row = Object.keys(patch).length > 0
        ? (await tx.update(users).set(patch).where(eq(users.id, current.id)).returning())[0]!
        : current
      if (touchesPlacement) await assertHeadInvariant(tx)
      if (patch.jobTitle !== undefined) {
        await tx.insert(userJobTitles).values({ userId: current.id, title: patch.jobTitle, changedBy: me.id })
      }
      // Own card and own contacts are not the journal's business; someone else's are.
      if ((!self || patch.isDirectionRoot !== undefined) && Object.keys(after).length > 0) {
        await record(tx, {
          actor: await journalActor(tx, me.id),
          action: 'user_updated',
          target: { kind: 'user', id: current.id, name: fullNameOf(row!) },
          before: self ? { isDirectionRoot: current.isDirectionRoot } : before,
          after: self ? { isDirectionRoot: row.isDirectionRoot } : after,
          basis: basisOfAll(powers),
        })
      }
      if (adminChanged) {
        // Switching it on clears the person's own settings: the entry lists what was there (before.rights).
        const cleared = input.isAdmin ? parseRightsMap(current.adminRights) : {}
        const clearedScope = input.isAdmin ? parseTaskVisibilityScope(current.taskVisibilityScope) : null
        await record(tx, {
          actor: await journalActor(tx, me.id),
          action: 'admin_changed',
          target: { kind: 'user', id: current.id, name: fullNameOf(row!) },
          before: {
            isAdmin: current.isAdmin,
            ...(Object.keys(cleared).length > 0 ? { rights: cleared } : {}),
            ...(clearedScope ? { taskVisibility: { mode: 'selected', scope: clearedScope } } : {}),
          },
          after: { isAdmin: input.isAdmin },
          basis: basisOf(rightBasis(me, 'grant_rights')),
        })
      }
      await recordMcpExecution(tx, [])
      return row!
    })
    return loadUserDtoFor(db, updated, actor.id)
  } catch (error) {
    throw placeGone(error) ?? error
  }
}

export async function updateOwnContacts(db: Db, actorId: string, input: UpdateMyContactsInput): Promise<UserDto> {
  const patch: Partial<Pick<User, 'phone' | 'email' | 'birthDate' | 'workSchedule'>> = {}
  if (input.phone !== undefined) patch.phone = input.phone
  if (input.email !== undefined) patch.email = input.email
  if (input.birthDate !== undefined) patch.birthDate = input.birthDate
  if (input.workSchedule !== undefined) patch.workSchedule = input.workSchedule
  if (Object.keys(patch).length === 0) return loadUserDto(db, await loadTarget(db, actorId))
  const [row] = await db.update(users).set(patch).where(eq(users.id, actorId)).returning()
  if (!row) throw apiError(404, 'not_found')
  return loadUserDto(db, row)
}

// ---------- admin actions on an account ----------

/**
 * «Сбросить вход»: a fresh link and a reset password and 2FA, every entrance closed with it (closeAllEntrances). Who may is
 * checkAccountAction (rights.ts), asked after the locks with the rights as they are now: an account that was signed into
 * is handed over, so only an administrator or the owner may — and nobody outranked, never oneself; before the first
 * sign-in it is just the invitation again, right 1, and still not for a pending administrator or someone who holds
 * rights the inviter lacks. The owner's sign-in is reset in the server console only.
 */
export async function reissueInvite(db: Db, actor: ServiceActor, id: string, options: LinkOptions): Promise<InviteLinkResponse> {
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const target = await loadTarget(tx, id)
    const account = await accountTargetOf(tx, target)
    const refused = checkAccountAction(me, account, 'reissue')
    if (refused) throw forbidden(accountActionMessage('reissue', refused))
    if (target.disabledAt) throw apiError(409, 'conflict', { message: 'Пользователь отключён' })

    // An account in use is reset in the administrator’s word; before the first sign-in it is right 1.
    const basis = basisOf(account.inUse ? (me.role === 'owner' ? 'owner' : 'admin') : rightBasis(me, 'invite'))
    const link = await resetAccessInTransaction(tx, target.id, {
      createdBy: me.id,
      publicUrl: options.publicUrl,
      inTransaction: async (inner, user) => {
        await record(inner, {
          actor: await journalActor(inner, me.id),
          action: 'invite_reissued',
          target: { kind: 'user', id: user.id, name: fullNameOf(user) },
          basis,
        })
      },
    })
    if (!link) throw apiError(404, 'not_found')
    return link
  })
}

/**
 * Right 4, and not on someone who outranks the blocker (checkAccountAction). The account stops working at once: every
 * entrance is closed (closeAllEntrances — sessions, pushes, Telegram, the tokens and keys of AI assistants with their
 * codes, unused invitations) and an unblock brings back none of them; the caller closes the sockets.
 */
export async function disableUser(db: Db, actor: ServiceActor, id: string): Promise<UserDto> {
  const updated = await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const admins = await lockActiveAdmins(tx)
    const me = await currentActor(tx, actor)
    const current = await loadTarget(tx, id)
    const org = await loadOrg(tx)
    const isReport = org.isBelow(id, me.id)
    const refused = checkAccountAction(me, await accountTargetOf(tx, current), 'block', isReport)
    if (refused) {
      // The last administrator who blocks themselves is told that, not only «not yourself».
      if (refused === 'own' && current.isAdmin && !current.disabledAt && !admins.some((admin) => admin.id !== current.id)) {
        throw apiError(409, 'last_admin', { message: 'Нельзя отключить последнего администратора' })
      }
      throw forbidden(accountActionMessage('block', refused))
    }
    const [headed] = await tx.select({ id: units.id }).from(units).where(eq(units.headUserId, current.id)).limit(1)
    if (headed) throw apiError(409, 'unit_head_active', { message: 'Сначала снимите или замените главу отдела', details: { unitId: headed.id } })
    if (current.disabledAt) {
      await recordMcpExecution(tx, [])
      return current
    }
    if (org.reportsOf(current.id).some((reportId) => org.isActive(reportId))) {
      throw apiError(409, 'has_subordinates', { message: 'У сотрудника есть подчинённые: сначала переведите их к другому руководителю' })
    }
    if (current.isAdmin && !admins.some((admin) => admin.id !== current.id)) {
      throw apiError(409, 'last_admin', { message: 'Нельзя отключить последнего администратора' })
    }
    const [row] = await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, current.id)).returning()
    await closeAllEntrances(tx, current.id)
    await cancelUserReminders(tx, current.id)
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'user_blocked',
      target: { kind: 'user', id: current.id, name: fullNameOf(row!) },
      basis: basisOf(!hasRight(me, 'block') && isReport ? 'tree' : rightBasis(me, 'block')),
    })
    return row!
  })
  return loadUserDtoFor(db, updated, actor.id)
}

/**
 * Right 4, and not on someone who outranks the one returning them (checkAccountAction). Gives the account back: the
 * password and 2FA are as they were. What was cut at the blocking stays cut — the sessions, Telegram and the AI
 * assistants connect again. Refused while the manager is blocked (409): return them first or move the person to another
 * manager.
 */
export async function unblockUser(db: Db, actor: ServiceActor, id: string): Promise<UserDto> {
  const updated = await db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const current = await loadTarget(tx, id)
    const refused = checkAccountAction(me, await accountTargetOf(tx, current), 'unblock')
    if (refused) throw forbidden(accountActionMessage('unblock', refused))
    if (!current.disabledAt) {
      await recordMcpExecution(tx, [])
      return current
    }
    const org = await loadOrg(tx)
    const managerId = org.managerOf(current.id)
    if (managerId !== null && !org.isActive(managerId)) {
      throw apiError(409, 'conflict', {
        message: 'Руководитель сотрудника отключён: сначала верните его или переведите сотрудника к другому руководителю',
      })
    }
    const [row] = await tx.update(users).set({ disabledAt: null }).where(eq(users.id, current.id)).returning()
    await assertHeadInvariant(tx)
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'user_unblocked',
      target: { kind: 'user', id: current.id, name: fullNameOf(row!) },
      basis: basisOf(rightBasis(me, 'block')),
    })
    return row!
  })
  return loadUserDtoFor(db, updated, actor.id)
}

/**
 * «Новый пароль»: a one-time link (72 hours, the newest replaces the rest) by which someone who forgot the password sets a new one,
 * confirmed by the current code from the app. The code from the app, the recovery codes, Telegram and the AI assistants stay; the
 * sign-ins on the devices close when the link is used. Who may is checkAccountAction ('password', rights.ts), asked after the locks
 * with the rights as they are now: only an administrator or the owner, never oneself or the owner (the owner's link comes from the
 * server console: `npm run password:link`). 409 for a blocked account and for one without a password and a code from the app — that
 * one needs the invitation again.
 */
export async function issuePasswordLink(db: Db, actor: ServiceActor, id: string, options: LinkOptions): Promise<InviteLinkResponse> {
  return db.transaction(async (tx) => {
    await lockAllUsers(tx)
    const me = await currentActor(tx, actor)
    const target = await loadTarget(tx, id)
    const refused = checkAccountAction(me, await accountTargetOf(tx, target), 'password')
    if (refused) throw forbidden(accountActionMessage('password', refused))
    if (target.disabledAt) throw apiError(409, 'conflict', { message: 'Пользователь отключён' })
    if (!hasSignIn(target)) throw apiError(409, 'conflict', { message: NO_SIGN_IN_MESSAGE })

    const link = await createPasswordLink(tx, target.id, { createdBy: me.id, publicUrl: options.publicUrl })
    await record(tx, {
      actor: await journalActor(tx, me.id),
      action: 'password_link_issued',
      target: { kind: 'user', id: target.id, name: fullNameOf(target) },
      basis: basisOf(me.role === 'owner' ? 'owner' : 'admin'),
    })
    return link
  })
}
