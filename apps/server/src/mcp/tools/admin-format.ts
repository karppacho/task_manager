import { ADMIN_RIGHTS, type AdminRight, type JournalAction, type JournalEntryDto, type OwnershipPreviewDto, type PendingInviteDto,
  type PersonRightsDto, type TaskVisibilitySetting, type UserDto } from '@task-manager/shared/model'
import { fullName, type Directory } from '../common'
import { shortMoment } from './read-format'

const roleText = (role: string) => role === 'owner' ? 'собственник' : 'сотрудник'
const yesNo = (value: boolean) => value ? 'да' : 'нет'
const rightText = (key: AdminRight) => {
  const right = ADMIN_RIGHTS.find(right => right.key === key)!
  return `${right.number}. ${right.label} (${key})`
}
const rightsText = (rights: readonly AdminRight[]) => rights.length ? rights.map(rightText).join('; ') : 'нет'
const personalRightsText = (rights: Partial<Record<AdminRight, boolean>>) => {
  const explicit = ADMIN_RIGHTS.filter(right => rights[right.key] !== undefined)
    .map(right => `${rightText(right.key)}: ${yesNo(rights[right.key]!)}`)
  return explicit.length ? `${explicit.join('; ')}; остальные — наследовать от отдела` : 'нет личных настроек; все — наследовать от отдела'
}

export function personalTaskVisibility(rights: PersonRightsDto): TaskVisibilitySetting {
  const full = rights.personal.see_all_tasks
  return rights.taskVisibility ?? { mode: full === undefined ? 'inherit' : full ? 'all' : 'default' }
}

function visibilityText(rights: PersonRightsDto, dir?: Pick<Directory, 'units' | 'offices'>): string {
  const setting = personalTaskVisibility(rights)
  if (setting.mode !== 'selected') return { inherit: 'Как у отдела', all: 'Вся компания', default: 'Обычный доступ' }[setting.mode]
  const names = (ids: string[], places?: { id: string; name: string }[]) => ids.map(id => {
    const place = places?.find(row => row.id === id)
    return place ? `${place.name} (id ${id})` : id
  }).join(', ') || 'нет'
  return `Выборочно. Отделы: ${names(setting.scope.unitIds, dir?.units)}. Офисы: ${names(setting.scope.officeIds, dir?.offices)}`
}

export function personRightsText(rights: PersonRightsDto, dir?: Pick<Directory, 'units' | 'offices'>): string {
  return [`Права сотрудника: person_id=${rights.userId}. Администратор: ${yesNo(rights.isAdmin)} (is_admin=${rights.isAdmin}).`,
    `Личные настройки: ${rights.isAdmin ? 'у администратора нет личных настроек; все права по статусу администратора' : personalRightsText(rights.personal)}.`, `От отдела: ${rightsText(rights.fromUnit)}.`,
    ...(!rights.isAdmin ? [`Личная видимость задач: ${visibilityText(rights, dir)}.`] : []),
    `Действующие права: ${rightsText(rights.effective)}.`].join('\n')
}

export function pendingInvitesText(invites: readonly PendingInviteDto[]): string {
  return [`Ожидающих приглашений: ${invites.length}.`, ...invites.map(invite =>
    `• ${invite.firstName} ${invite.lastName} (логин ${invite.login}, person_id=${invite.userId}); invite_id=${invite.id}; ` +
    `создано ${shortMoment(invite.createdAt)}, действует до ${shortMoment(invite.expiresAt)} по Москве; ` +
    `created_at=${invite.createdAt}; expires_at=${invite.expiresAt}; created_by=${invite.createdBy ?? 'null'}; ` +
    'ссылка передаётся вручную (link_delivery=manual), письмо не отправлено.'),
  invites.length ? 'Для отзыва конкретной ссылки передайте её invite_id в revoke_pending_invite.' : 'Действующих ожидающих приглашений нет.'].join('\n')
}

const fieldNames: Record<string, string> = { firstName: 'Имя', lastName: 'Фамилия', jobTitle: 'Должность', login: 'Логин',
  managerId: 'Руководитель ID', managerName: 'Руководитель', unitId: 'Отдел ID', unitName: 'Отдел', officeId: 'Офис ID',
  officeName: 'Офис', isAdmin: 'Администратор', isDirectionRoot: 'Отдельное направление', role: 'Роль', rights: 'Права', birthDate: 'Дата рождения заполнена',
  workSchedule: 'График', divisionScope: 'Охват подразделений', divisionIds: 'Подразделения ID',
  ownerId: 'Собственник ID', ownerName: 'Собственник', accounts: 'Учётки', inviteId: 'Приглашение ID', status: 'Статус' }
const actionNames: Record<JournalAction, string> = { user_invited: 'Приглашён сотрудник', user_updated: 'Изменён профиль или структура',
  user_blocked: 'Сотрудник отключён', user_unblocked: 'Сотрудник возвращён', user_sessions_revoked: 'Сброшены web-сессии',
  invite_reissued: 'Выдана новая ссылка входа', invite_revoked: 'Приглашение отозвано', password_link_issued: 'Выдана ссылка нового пароля',
  password_changed_by_link: 'Пароль изменён по ссылке', rights_changed: 'Изменены личные права', admin_changed: 'Изменён статус администратора',
  unit_rights_changed: 'Изменены права отдела', ownership_transferred: 'Передана роль собственника',
  unit_created: 'Создан отдел', unit_renamed: 'Переименован отдел', unit_deleted: 'Удалён отдел',
  office_created: 'Создан офис', office_renamed: 'Переименован офис', office_deleted: 'Удалён офис', offices_filled: 'Заполнены офисы сотрудников',
  group_deleted: 'Удалена группа', group_restored: 'Восстановлена группа', division_created: 'Создано подразделение',
  division_updated: 'Изменено подразделение', division_archived: 'Подразделение архивировано',
  division_deleted: 'Подразделение удалено', unit_divisions_changed: 'Изменён охват отдела',
  unit_heads_changed: 'Изменены главы отделов', office_structure_changed: 'Изменены связи офиса' }
// The journal never needs credential/proof fields, including inside historical nested objects.
const secretField = /password|hash|token|secret|totp|recovery|inviteurl|downloadurl/i
function valueText(value: unknown): string {
  if (value === undefined) return 'не задано'
  if (value === null) return 'нет'
  if (typeof value === 'boolean') return yesNo(value)
  if (typeof value === 'string') return `«${value}»`
  if (Array.isArray(value)) return value.length ? `[${value.map(valueText).join('; ')}]` : '[]'
  if (typeof value === 'object') return `{${Object.entries(value).filter(([key]) => !secretField.test(key))
    .map(([key, item]) => {
      const right = ADMIN_RIGHTS.find(right => right.key === key)
      return `${fieldNames[key] ?? (right ? `${right.label} (${right.key})` : key)}: ${valueText(item)}`
    }).join('; ')}}`
  return String(value)
}
export function journalText(items: readonly JournalEntryDto[], nextBefore: number | null): string {
  return [`Записей журнала: ${items.length}.`, ...items.map(entry => {
    const before = entry.before ?? {}, after = entry.after ?? {}
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => !secretField.test(key))
    const changes = keys.map(key => `  ${fieldNames[key] ?? key} (${key}): ${valueText(before[key])} → ${valueText(after[key])}.`)
    return [`• Запись id=${entry.id}; ${shortMoment(entry.at)} по Москве (at=${entry.at}); ${actionNames[entry.action] ?? entry.action} (action=${entry.action}).`,
      `  Кто: ${entry.actor.name || 'неизвестный'} (actor_id=${entry.actor.id ?? 'null'}); цель: ${entry.target.name || entry.target.kind} (target_kind=${entry.target.kind}, target_id=${entry.target.id ?? 'null'}).`,
      `  Основание: ${entry.basis}; источник: ${entry.via ? `через ${entry.via}` : 'веб или историческая запись'}.`,
      ...(changes.length ? changes : ['  Изменённых полей в записи нет.'])].join('\n')
  }), `next_before=${nextBefore ?? 'null'}. ${nextBefore === null ? 'Это последняя страница.' : `Для следующей страницы вызовите get_admin_journal с before=${nextBefore} и прежними фильтрами.`}`].join('\n')
}

export function accountStatusText(status: 'active' | 'invited' | 'disabled', signInSet: boolean): string {
  const label = status === 'disabled' ? 'отключён' : status === 'invited' ? 'приглашён' : 'активен'
  return `Статус: ${label} (status=${status}); вход с паролем и 2FA ${signInSet ? 'настроен' : 'не настроен'} (sign_in_set=${signInSet}).`
}
export function personSummaryText(user: UserDto): string {
  return `${fullName(user)} (person_id=${user.id}, логин ${user.login}); роль: ${roleText(user.role)} (role=${user.role}); ` +
    `администратор: ${yesNo(user.isAdmin)} (is_admin=${user.isAdmin}); отключён: ${yesNo(user.disabled)} (disabled=${user.disabled}); ` +
    `руководитель ID: ${user.managerId ?? 'нет'}; отдел ID: ${user.unitId ?? 'нет'}; офис ID: ${user.officeId ?? 'нет'}; ` +
    `division_scope=${user.divisionScope}; division_ids=${user.divisionIds.length ? user.divisionIds.join(', ') : '[]'}.`
}
export function ownershipPreviewText(preview: OwnershipPreviewDto): string {
  const state = (account: OwnershipPreviewDto['accountChanges'][number]['before']) =>
    `роль ${roleText(account.role)} (role=${account.role}), администратор ${yesNo(account.isAdmin)} (is_admin=${account.isAdmin}), ` +
    `руководитель ID ${account.managerId ?? 'нет'}, личные права: ${account.isAdmin ? 'нет личных настроек; все права по статусу администратора' : personalRightsText(account.rights)}`
  return [`План передачи собственника: ${preview.oldOwner.name} (id ${preview.oldOwner.id}) → ${preview.newOwner.name} (id ${preview.newOwner.id}).`,
    `Изменения учёток (${preview.accountChanges.length}):`, ...preview.accountChanges.map(change =>
      `• Сотрудник id ${change.userId}: ${state(change.before)} → ${state(change.after)}.`),
    `Изменения дерева (${preview.treeChanges.length}):`, ...preview.treeChanges.map(change =>
      `• ${change.name} (id ${change.userId}): руководитель ID ${change.managerIdBefore ?? 'нет'} → ${change.managerIdAfter ?? 'нет'}; уровень ${change.levelBefore} → ${change.levelAfter}.`),
    ...(preview.treeChanges.length ? [] : ['Изменений дерева нет.']),
    `Конфликты (${preview.conflicts.length}):`, ...preview.conflicts.map(conflict =>
      `• Отдел «${conflict.unitName}» (unit_id=${conflict.unitId}); глава head_user_id=${conflict.headUserId}; ` +
      `сотрудники user_ids=${conflict.userIds.length ? conflict.userIds.join(', ') : '[]'}: ` +
      `${conflict.reason === 'inactive_head' ? 'глава отключён' : 'сотрудники окажутся вне ветки главы'} (reason=${conflict.reason}).`),
    ...(preview.conflicts.length ? [] : ['Конфликтов нет.']),
    `Подтверждение разрешено: ${yesNo(preview.canConfirm)} (can_confirm=${preview.canConfirm}).`,
    `person=${preview.newOwner.id}`, `preview_token=${preview.previewToken}`,
    preview.canConfirm ? 'Покажите этот конкретный план пользователю. Только после явного согласия передайте person и preview_token в confirm_owner_transfer с ровно одним текущим code или recovery_code и прежним подключением.'
      : 'Не подтверждайте передачу: сначала устраните перечисленные конфликты и получите новый просмотр.'].join('\n')
}
