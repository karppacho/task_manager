import type { Role } from './types'
import type { TaskVisibilityScope } from './task-visibility'

// Administrator rights (PM 29.10): eleven checkboxes, set on a person and on a department; the person's own
// setting wins. «Администратор» (users.is_admin) is the switch for all of them, and the owner always holds all of them.
// Pure rules, shared by the server and the web app.

export const ADMIN_RIGHT_KEYS = [
  'invite',
  'set_structure',
  'edit_profile',
  'block',
  'see_all_tasks',
  'manage_units',
  'see_pulse',
  'manage_groups',
  'set_hot',
  'grant_rights',
  'edit_tasks',
] as const
export type AdminRight = (typeof ADMIN_RIGHT_KEYS)[number]

export interface AdminRightInfo {
  key: AdminRight
  /** The PM's numbering (29.10): texts and the journal name rights by it. */
  number: number
  label: string
  hint: string
}

export const ADMIN_RIGHTS: readonly AdminRightInfo[] = [
  { key: 'invite', number: 1, label: 'Приглашать сотрудников', hint: 'Новый сотрудник встаёт под вас; другого руководителя выбирает право «Менять руководителя, отдел и офис». Руководители приглашают в свою ветку и без этого права.' },
  { key: 'set_structure', number: 2, label: 'Менять руководителя, отдел и офис', hint: 'Любому сотруднику, кроме собственника; перевести человека к себе в ветку может только администратор. Руководители меняют их своим людям и без этого права.' },
  { key: 'edit_profile', number: 3, label: 'Менять имя и роль', hint: 'А ещё день рождения и график работы любого сотрудника.' },
  { key: 'block', number: 4, label: 'Блокировать и возвращать учётки', hint: 'Отключить сотрудника и вернуть отключённого — кроме тех, у кого есть права, которых нет у вас.' },
  { key: 'see_all_tasks', number: 5, label: 'Видеть все задачи', hint: 'Задачи всей компании, а не только своей ветки.' },
  { key: 'manage_units', number: 6, label: 'Вести подразделения, отделы и офисы', hint: 'Вести структуру компании, охват отделов, руководителей и адреса. Переводы людей проверяются отдельно по кадровым полномочиям.' },
  { key: 'see_pulse', number: 7, label: 'Видеть пульс всех', hint: 'Пульс и загрузку любого сотрудника.' },
  { key: 'manage_groups', number: 8, label: 'Управлять чужими группами', hint: 'Удалять и восстанавливать группы, не читая переписку.' },
  { key: 'set_hot', number: 9, label: 'Ставить «Горит» на любые видимые задачи', hint: 'И снимать его.' },
  { key: 'grant_rights', number: 10, label: 'Раздавать права', hint: 'Только те, что есть у самого. Свои права и права собственника не меняются.' },
  { key: 'edit_tasks', number: 11, label: 'Менять чужие задачи как собственник', hint: 'Срок, ответственный, «Горит», отмена, возврат — всё, что может постановщик.' },
]

const KEYS = new Set<string>(ADMIN_RIGHT_KEYS)
export const isAdminRight = (value: string): value is AdminRight => KEYS.has(value)

/** A person's own settings: true or false per right, a missing right follows the department. A department's: true. */
export type RightsMap = Partial<Record<AdminRight, boolean>>

/** What is stored, read leniently: unknown keys and non-boolean values are dropped, so an unknown right is no right. */
export function parseRightsMap(value: unknown): RightsMap {
  const map: RightsMap = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return map
  for (const [key, flag] of Object.entries(value)) if (isAdminRight(key) && typeof flag === 'boolean') map[key] = flag
  return map
}

export interface RightsHolder {
  role?: Role
  /** «Администратор»: every right. */
  isAdmin: boolean
  /** The rights in effect; the server fills them for every actor and for the viewer's own UserDto. */
  rights?: readonly AdminRight[]
  taskVisibilityScope?: TaskVisibilityScope
}

/** The owner and «Администратор» hold everything; anyone else — their own setting, else the department's. */
export function effectiveRights(input: { role: Role; isAdmin: boolean; personal: RightsMap; unit: RightsMap }): AdminRight[] {
  if (input.role === 'owner' || input.isAdmin) return [...ADMIN_RIGHT_KEYS]
  return ADMIN_RIGHT_KEYS.filter((right) => input.personal[right] ?? input.unit[right] === true)
}

export function hasRight(holder: RightsHolder, right: AdminRight): boolean {
  return holder.role === 'owner' || holder.isAdmin || holder.rights?.includes(right) === true
}

function coversTaskVisibility(actor: RightsHolder, target: RightsHolder): boolean {
  const targetScope = target.taskVisibilityScope
  if (!targetScope || hasRight(actor, 'see_all_tasks')) return true
  const ownScope = actor.taskVisibilityScope
  return targetScope.unitIds.every(id => ownScope?.unitIds.includes(id)) &&
    targetScope.officeIds.every(id => ownScope?.officeIds.includes(id))
}

/** Every right the holder has. */
export function rightsOf(holder: RightsHolder): AdminRight[] {
  return ADMIN_RIGHT_KEYS.filter((right) => hasRight(holder, right))
}

/** «Администрирование» is for those with a right it serves: blocking, departments and offices, groups, rights. */
export function canSeeAdminSection(holder: RightsHolder): boolean {
  return (['block', 'manage_units', 'manage_groups', 'grant_rights'] as const).some((right) => hasRight(holder, right))
}

/** The admin journal is for those who hand out rights (the owner and admins hold that right too). */
export function canSeeJournal(holder: RightsHolder): boolean {
  return hasRight(holder, 'grant_rights')
}

// ---------- handing out rights (decision 2) ----------

export type RightsChangeRefusal = 'no_right' | 'own' | 'owner' | 'stronger' | 'not_held' | 'admin_only'

export const RIGHTS_CHANGE_MESSAGES: Record<RightsChangeRefusal, string> = {
  no_right: 'Для этого действия у вас нет полномочий выдавать права.',
  own: 'Свои права менять нельзя.',
  owner: 'Права собственника не меняются: у него есть все.',
  stronger: 'У сотрудника есть права, которых нет у вас: менять его права нельзя.',
  not_held: 'Выдавать и снимать можно только те права, которые есть у вас.',
  admin_only: 'Назначать и снимать администраторов может только собственник.',
}

export interface RightsChangeTarget extends RightsHolder {
  id: string
  role: Role
}

/**
 * Whether `actor` may change `target`'s rights: set or clear the personal `rights`, and/or switch «Администратор»
 * (`admin`). The right to hand out rights; never one's own and never the owner's; not someone who holds a right the
 * actor lacks; only rights the actor holds; an actual administrator switch only by the owner. Null = allowed.
 */
export function checkRightsChange(
  actor: RightsHolder & { id: string },
  target: RightsChangeTarget,
  change: { rights?: readonly AdminRight[]; admin?: boolean },
  isReport = false,
): RightsChangeRefusal | null {
  if (!hasRight(actor, 'grant_rights') && !isReport) return 'no_right'
  if (actor.id === target.id) return 'own'
  if (target.role === 'owner') return 'owner'
  const mine = new Set(rightsOf(actor))
  if (rightsOf(target).some((right) => !mine.has(right)) || !coversTaskVisibility(actor, target)) return 'stronger'
  if ((change.rights ?? []).some((right) => !mine.has(right))) return 'not_held'
  if (change.admin !== undefined && change.admin !== !!target.isAdmin && actor.role !== 'owner') return 'admin_only'
  return null
}

/** A department's rights: the right to hand out rights, and only rights the actor holds. */
export function checkUnitRightsChange(actor: RightsHolder, rights: readonly AdminRight[]): RightsChangeRefusal | null {
  if (!hasRight(actor, 'grant_rights')) return 'no_right'
  const mine = new Set(rightsOf(actor))
  return rights.some((right) => !mine.has(right)) ? 'not_held' : null
}

/**
 * The target holds a right the actor lacks, or is an administrator while the actor is neither one nor the owner. Such a
 * person is out of the actor's reach: their rights, their account and their department's rights (security review 30.10).
 */
export function outranks(target: RightsHolder, actor: RightsHolder): boolean {
  if (actor.role === 'owner') return false
  const mine = new Set(rightsOf(actor))
  return rightsOf(target).some((right) => !mine.has(right)) ||
    (target.isAdmin && !actor.isAdmin) || !coversTaskVisibility(actor, target)
}

// ---------- blocking, returning, «Сбросить вход» and «Новый пароль» (decisions 3 and 9, security review 30.10) ----------

export type AccountAction = 'block' | 'unblock' | 'reissue' | 'password' | 'sessions'
export type AccountActionRefusal = 'own' | 'owner' | 'no_right' | 'admin_only' | 'stronger'

export interface AccountTarget extends RightsHolder {
  id: string
  role: Role
  /** For «Сбросить вход»: the account was signed into (a password is set, or someone has signed in with it). */
  inUse?: boolean
}

/**
 * Whether `actor` may block, return or reset the sign-in of `target`, or give them a link for a new password. Never oneself and
 * the owner only by a real administrator (the owner still cannot act on themselves). Blocking and
 * returning — right 4. «Сбросить вход» hands the account over: once it was signed into, only an administrator or the owner may
 * (as before wave C); before the first sign-in it is just the invitation again — right 1. «Новый пароль» is for an account that
 * has signed in, so it follows the same rule as that reset: only an administrator or the owner. Web-session reset is also
 * strictly for a real administrator or owner, including a target that has never signed in. Nobody acts on someone who
 * outranks them. Null = allowed; active reports are the caller's check.
 */
export function checkAccountAction(actor: RightsHolder & { id: string }, target: AccountTarget, action: AccountAction, isReport = false): AccountActionRefusal | null {
  if (target.role === 'owner' && !(actor.role === 'owner' || actor.isAdmin)) return 'owner'
  if (actor.id === target.id) return 'own'
  if (action === 'password' || action === 'sessions' || (action === 'reissue' && target.inUse)) {
    if (!(actor.role === 'owner' || actor.isAdmin)) return 'admin_only'
  } else if (!(action === 'block' && isReport) && !hasRight(actor, action === 'reissue' ? 'invite' : 'block')) {
    return 'no_right'
  }
  return outranks(target, actor) ? 'stronger' : null
}

/** The text of a refusal, for the server's 403 and the screen's explanation. */
export function accountActionMessage(action: AccountAction, refusal: AccountActionRefusal): string {
  if (action === 'sessions') {
    switch (refusal) {
      case 'own':
        return 'Себе сбросить сессии здесь нельзя: используйте «Выйти на всех устройствах»'
      case 'stronger':
        return 'У сотрудника есть права, которых нет у вас: сбросить его сессии нельзя'
      default:
        return 'Сбросить сессии другого пользователя может только администратор'
    }
  }
  if (action === 'password') {
    switch (refusal) {
      case 'owner':
        return 'Ссылку для нового пароля собственнику выдаёт только администратор'
      case 'own':
        return 'Себе ссылку для нового пароля выдать нельзя'
      case 'stronger':
        return 'У сотрудника есть права, которых нет у вас: выдать ему ссылку для нового пароля нельзя'
      default:
        return 'Ссылку для нового пароля выдаёт только администратор'
    }
  }
  switch (refusal) {
    case 'owner':
      return action === 'reissue'
        ? 'Вход собственника сбрасывает только администратор'
        : action === 'block'
          ? 'Отключить собственника может только администратор'
          : 'Вернуть собственника может только администратор'
    case 'own':
      return action === 'reissue' ? 'Себе сбросить вход нельзя' : 'Себя отключить нельзя'
    case 'no_right':
      return action === 'reissue'
        ? 'Новую ссылку тому, кто ещё не входил, выдаёт тот, у кого есть право «Приглашать сотрудников»'
        : action === 'block'
          ? 'Отключить можно подчинённого по структуре или по праву «Блокировать и возвращать учётки»'
          : 'Для этого нужно право «Блокировать и возвращать учётки»'
    case 'admin_only':
      return 'Сбросить вход тому, кто уже входил, может только администратор'
    case 'stronger':
      return action === 'reissue'
        ? 'У сотрудника есть права, которых нет у вас: выдать ему новую ссылку нельзя'
        : action === 'block'
          ? 'У сотрудника есть права, которых нет у вас: отключить его нельзя'
          : 'У сотрудника есть права, которых нет у вас: вернуть его нельзя'
  }
}
