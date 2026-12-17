import {
  accountActionMessage, buildOrg, checkAccountAction, checkRightsChange, hasRight, RIGHTS_CHANGE_MESSAGES,
  type AdminUsersDto, type PendingInviteDto, type UserDto,
} from '@task-manager/shared/model'
import { mayOfferOwnership } from './ownershipFlow'

export type AccessRow = AdminUsersDto['users'][number]
export type AccessAction = 'sessions' | 'password' | 'reset' | 'reinvite' | 'disable' | 'unblock' | 'grant' | 'remove-admin' | 'ownership' | 'revoke' | 'invite'
export interface AccessCommand { action: AccessAction; userId?: string; inviteId?: string }
export interface AccessData { viewer: UserDto; rows: AccessRow[]; invites: PendingInviteDto[] }
const registryOrgs = new WeakMap<AccessRow[], ReturnType<typeof buildOrg>>()
function registryOrg(rows: AccessRow[]) {
  const cached = registryOrgs.get(rows)
  if (cached) return cached
  const org = buildOrg(rows.map(row => row.user), { preserveVisibleRoots: true })
  registryOrgs.set(rows, org)
  return org
}
export interface AccessOption { action: AccessAction; label: string; disabled?: string }
export const ACCESS_LABELS: Record<AccessAction, string> = {
  sessions: 'Сбросить сессии', password: 'Новый пароль', reset: 'Сбросить вход', reinvite: 'Создать новую ссылку',
  disable: 'Отключить', unblock: 'Вернуть', grant: 'Сделать администратором', 'remove-admin': 'Снять права администратора',
  ownership: 'Передать роль собственника…', revoke: 'Отозвать приглашение', invite: 'Пригласить сотрудника',
}
export function accessLevel(user: UserDto): 'owner' | 'admin' | 'member' {
  return user.role === 'owner' ? 'owner' : user.isAdmin ? 'admin' : 'member'
}
export function accessLevelLabel(user: UserDto): string {
  return { owner: 'Собственник', admin: 'Администратор', member: 'Сотрудник' }[accessLevel(user)]
}
export function accessStatus(row: AccessRow): 'active' | 'pending' | 'disabled' {
  return row.user.disabled ? 'disabled' : row.signInSet ? 'active' : 'pending'
}
export function accessStatusLabel(row: AccessRow): string {
  return row.user.disabled ? 'Отключён' : row.signInSet ? 'Активен' : row.user.lastLoginAt ? 'Вход не настроен' : 'Не входил'
}
export function mayCreateInvite(data: AccessData): boolean {
  const org = registryOrg(data.rows)
  return !data.viewer.disabled && (hasRight(data.viewer, 'invite')
    || org.reportsOf(data.viewer.id).some(id => org.isActive(id)))
}

/** Public directory fields can hide impossible actions; the server checks undisclosed target rights again. */
export function accessRefusal(data: AccessData, command: AccessCommand): string | null {
  const { viewer, rows, invites } = data
  const { action } = command
  if (viewer.disabled) return 'Учётная запись отключена.'
  if (action === 'invite') return mayCreateInvite(data) ? null : 'Приглашать могут сотрудники с правом «Приглашать» и руководители с активными подчинёнными.'
  const row = rows.find(item => item.user.id === command.userId)
  if (!row) return 'Сотрудник больше недоступен. Обновите реестр.'
  const user = row.user
  const inUse = row.signInSet || user.lastLoginAt !== null
  if (action === 'ownership') return mayOfferOwnership(viewer, user) ? null : 'Передать роль может только действующий собственник другому активному сотруднику.'
  if (action === 'grant' || action === 'remove-admin') {
    if (user.disabled) return 'Пользователь отключён.'
    if (user.isAdmin !== (action === 'remove-admin')) return 'Уровень доступа изменился. Обновите реестр.'
    const refused = checkRightsChange(viewer, user, { admin: action === 'grant' })
    if (refused) return RIGHTS_CHANGE_MESSAGES[refused]
    if (action === 'remove-admin' && rows.filter(item => !item.user.disabled && (item.user.isAdmin || item.user.role === 'owner')).length <= 1) {
      return 'Нельзя снять права последнего администратора.'
    }
    return null
  }
  const accountAction = action === 'reset' || action === 'reinvite' || action === 'revoke' ? 'reissue'
    : action === 'disable' ? 'block' : action
  const org = registryOrg(rows)
  const refused = checkAccountAction(viewer, { ...user, inUse }, accountAction, org.isBelow(user.id, viewer.id))
  if (refused) return accountActionMessage(accountAction, refused)
  if (action === 'unblock') {
    if (!user.disabled) return 'Учётная запись уже активна. Обновите реестр.'
    const manager = org.managerOf(user.id)
    return manager && !org.isActive(manager) ? 'Руководитель сотрудника отключён: сначала верните его или смените руководителя.' : null
  }
  if (user.disabled) return 'Пользователь отключён.'
  if (action === 'password' && !row.signInSet) return 'Пароль и второй фактор не настроены. Нужна новая ссылка-приглашение.'
  if (action === 'reset' && !inUse || action === 'reinvite' && inUse) return 'Состояние входа изменилось. Обновите реестр и проверьте действие.'
  if (action === 'revoke' && !invites.some(invite => invite.id === command.inviteId && invite.userId === user.id)) return 'Приглашение уже недоступно. Обновите реестр.'
  if (action === 'disable') {
    if (user.headedUnitIds.length) return 'Сначала снимите или замените главу отдела.'
    const reports = org.reportsOf(user.id).filter(id => org.isActive(id)).length
    if (reports) return `Активных подчинённых: ${reports}. Сначала переведите их к другому руководителю.`
    if (user.isAdmin && rows.filter(item => !item.user.disabled && (item.user.isAdmin || item.user.role === 'owner')).length <= 1) return 'Нельзя отключить последнего администратора.'
  }
  return null
}
export function accessOptions(data: AccessData, row: AccessRow, invite?: PendingInviteDto): AccessOption[] {
  const { user, signInSet } = row
  const inUse = signInSet || user.lastLoginAt !== null
  const actions: AccessAction[] = invite ? ['reinvite', 'revoke'] : user.disabled ? ['unblock']
    : ['sessions', ...(signInSet ? ['password' as const] : []), inUse ? 'reset' : 'reinvite', 'disable', user.isAdmin ? 'remove-admin' : 'grant', 'ownership']
  // Pending invitations after a reset still require a real administrator; their reissue is the reset action.
  if (invite && inUse) actions[0] = 'reset'
  return actions.flatMap(action => {
    const refused = accessRefusal(data, { action, userId: user.id, inviteId: invite?.id })
    if (!refused) return [{ action, label: ACCESS_LABELS[action] }]
    // Structural constraints stay visible and explained; missing authority is hidden.
    const policy = action === 'disable' ? checkAccountAction(data.viewer, { ...user, inUse }, 'block', registryOrg(data.rows).isBelow(user.id, data.viewer.id))
      : action === 'unblock' ? checkAccountAction(data.viewer, { ...user, inUse }, 'unblock') : 'no_right'
    return policy === null && !(!user.disabled && action === 'unblock') ? [{ action, label: ACCESS_LABELS[action], disabled: refused }] : []
  })
}
