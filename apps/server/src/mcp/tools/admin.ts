import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  ADMIN_RIGHT_KEYS, ConfirmOwnershipInput, CreateUserInput, JournalQuery, SetPersonRightsInput, UpdateUserInput,
  type PersonRightsDto, type UserDto,
} from '@task-manager/shared/model'
import { z } from 'zod'
import { apiError } from '../../http/errors'
import { loadJournal, loadPersonRightsFor, setPersonRights } from '../../modules/admin/service'
import { liveHub } from '../../modules/chats/hub'
import { listPendingInvites, revokePendingInvite } from '../../modules/people/pending-invites'
import { disableUser, inviteUser, issuePasswordLink, reissueInvite, unblockUser, updateUser } from '../../modules/people/service'
import { revokeUserWebSessions } from '../../modules/people/web-sessions'
import type { ServiceActor } from '../../modules/rights/service-actor'
import { defineTool, DESTRUCTIVE, fullName, ok, READ_ONLY, requestIdField, WRITE, type Directory, type Kit } from '../common'
import { adminOnce, adminRead, closePeople, directoryChanged, resyncPeople } from './admin-access'
import { journalText, ownershipPreviewText, pendingInvitesText, personRightsText, personSummaryText, personalTaskVisibility } from './admin-format'

const personField = z.string().trim().min(1).max(200).describe('Имя, логин или id сотрудника из list_people; «я» — пользователь. Id у пользователя не спрашивать')
const nullableId = z.uuid().nullable().optional()
const right = z.enum(ADMIN_RIGHT_KEYS)
const rightsMap = z.partialRecord(right, z.boolean())
const PersonSummary = z.strictObject({
  id: z.string(), name: z.string(), login: z.string(), role: z.enum(['owner', 'member']), is_admin: z.boolean(),
  is_direction_root: z.boolean().optional(),
  disabled: z.boolean(), manager_id: z.string().nullable(), unit_id: z.string().nullable(), office_id: z.string().nullable(),
  division_scope: z.enum(['unspecified', 'selected', 'all']), division_ids: z.array(z.string()),
})
const summary = (user: UserDto) => ({ id: user.id, name: fullName(user), login: user.login, role: user.role,
  is_admin: user.isAdmin, disabled: user.disabled, manager_id: user.managerId, unit_id: user.unitId, office_id: user.officeId,
  is_direction_root: user.isDirectionRoot === true,
  division_scope: user.divisionScope, division_ids: user.divisionIds })
const TaskVisibility = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('selected'), scope: z.strictObject({
    unit_ids: z.array(z.uuid()), office_ids: z.array(z.uuid()),
  }) }),
  z.strictObject({ mode: z.enum(['inherit', 'default', 'all']) }),
])
const RightsOut = z.strictObject({ person_id: z.string(), is_admin: z.boolean(), personal: rightsMap, task_visibility: TaskVisibility.optional(),
  from_unit: z.array(right), effective: z.array(right) })
function rightsOut(value: PersonRightsDto) {
  const setting = personalTaskVisibility(value)
  const task_visibility = setting.mode === 'selected'
    ? { mode: setting.mode, scope: { unit_ids: setting.scope.unitIds, office_ids: setting.scope.officeIds } }
    : setting
  return { person_id: value.userId, is_admin: value.isAdmin, personal: value.personal, from_unit: value.fromUnit,
    effective: value.effective, ...(!value.isAdmin && { task_visibility }) }
}
const LinkOut = { person_id: z.string(), invite_url: z.string(), expires_at: z.string(), link_delivery: z.literal('manual') }
const journalParty = z.strictObject({ id: z.string().nullable(), name: z.string() })
const JournalOut = z.strictObject({ id: z.number(), at: z.string(), actor: journalParty, via: z.string().nullable().optional(),
  action: z.string(), target: z.strictObject({ kind: z.string(), id: z.string().nullable(), name: z.string() }),
  before: z.record(z.string(), z.unknown()).nullable(), after: z.record(z.string(), z.unknown()).nullable(), basis: z.string() })
const accountState = z.strictObject({ role: z.enum(['owner', 'member']), isAdmin: z.boolean(), managerId: z.string().nullable(), rights: rightsMap })
const OwnershipPreview = z.strictObject({ previewToken: z.string(),
  oldOwner: z.strictObject({ id: z.string(), name: z.string() }), newOwner: z.strictObject({ id: z.string(), name: z.string() }),
  accountChanges: z.array(z.strictObject({ userId: z.string(), before: accountState, after: accountState })),
  treeChanges: z.array(z.strictObject({ userId: z.string(), name: z.string(), managerIdBefore: z.string().nullable(),
    managerIdAfter: z.string().nullable(), levelBefore: z.number(), levelAfter: z.number() })),
  canConfirm: z.boolean(), conflicts: z.array(z.strictObject({ unitId: z.string(), unitName: z.string(), headUserId: z.string(),
    userIds: z.array(z.string()), reason: z.enum(['inactive_head', 'outside_head']) })),
})
const freshActor = (kit: Kit) => adminRead(kit, undefined, async (_tx, actor) => actor)
async function withPerson(kit: Kit, person: string, run: (id: string, dir: Directory) => ReturnType<typeof adminOnce>) {
  const dir = await kit.load()
  const found = kit.resolve(dir, person, [...dir.byId.values()], 'не найден среди сотрудников', 'person')
  return 'error' in found ? found.error : run(found.user.id, dir)
}
const changedPerson = async (kit: Kit, user: UserDto) => {
  directoryChanged()
  await resyncPeople(kit, [user.id])
  return ok(`Данные сотрудника обновлены.\n${personSummaryText(user)}`, { person: summary(user) })
}

/** Thin adapters: all mutations and permission decisions remain in the web app's common services. */
export function registerAdminTools(server: McpServer, kit: Kit): void {
  const { ctx } = kit
  defineTool(server, kit, 'list_pending_invites', {
    title: 'Ожидающие приглашения', description: 'Приглашения, ещё не использованные для регистрации, которые вы вправе перевыпустить. Секретных ссылок в списке нет. link_delivery=manual: ссылку передают вручную, письмо не отправляется.',
    strictInput: true, input: {}, annotations: READ_ONLY,
    output: { invites: z.array(z.strictObject({ id: z.string(), userId: z.string(), login: z.string(), firstName: z.string(),
      lastName: z.string(), createdAt: z.string(), expiresAt: z.string(), createdBy: z.string().nullable(), linkDelivery: z.literal('manual') })) },
  }, async () => {
    const invites = await listPendingInvites(ctx.db, await freshActor(kit))
    return ok(pendingInvitesText(invites), { invites })
  })

  defineTool(server, kit, 'get_admin_journal', {
    title: 'Журнал администрирования', description: 'Изменения пользователей и доступа с основанием и источником. Нужно право выдавать права. Читайте следующие страницы по next_before, пока он не null. Паролей, кодов и секретных ссылок нет.',
    strictInput: true, annotations: READ_ONLY,
    input: { before: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).default(50),
      actor_id: z.uuid().optional(), target_id: z.uuid().optional(), action: z.string().max(40).optional() },
    output: { items: z.array(JournalOut), next_before: z.number().nullable() },
  }, async ({ before, limit, actor_id, target_id, action }) => {
    const page = await adminRead(kit, 'grant_rights', tx => loadJournal(tx, JournalQuery.parse({ before, limit, actorId: actor_id, targetId: target_id, action })))
    return ok(journalText(page.items, page.nextBefore), { items: page.items, next_before: page.nextBefore })
  })

  defineTool(server, kit, 'get_person_rights', {
    title: 'Права сотрудника', description: 'Личные права, права отдела и действующие права сотрудника, включая личный режим видимости задач и выбранные отделы и офисы. Доступны его руководителям по цепочке и обладателям права выдачи прав.',
    strictInput: true, input: { person: personField }, output: { rights: RightsOut }, annotations: READ_ONLY,
  }, ({ person }) => withPerson(kit, person, async (id, dir) => {
    const rights = await adminRead(kit, undefined, (tx, actor) => loadPersonRightsFor(tx, actor, id))
    return ok(personRightsText(rights, dir), { rights: rightsOut(rights) })
  }))

  defineTool(server, kit, 'invite_person', {
    title: 'Пригласить сотрудника', description: 'Создать сотрудника и одноразовую ссылку регистрации. Руководитель с подчинёнными или право приглашать; при праве менять структуру укажите manager. Администратора назначает только собственник. Ссылка показана один раз только вам, передайте её человеку вручную; письмо не отправляется. После обрыва повторите с прежним request_id: повтор даст квитанцию без ссылки.',
    strictInput: true, annotations: WRITE,
    input: { login: CreateUserInput.shape.login, first_name: CreateUserInput.shape.firstName, last_name: CreateUserInput.shape.lastName,
      manager: personField.optional(), job_title: CreateUserInput.shape.jobTitle, unit_id: nullableId, office_id: nullableId,
      division_scope: z.enum(['unspecified', 'selected', 'all']).optional(), division_ids: CreateUserInput.shape.divisionIds,
      is_admin: z.boolean().default(false), request_id: requestIdField },
    output: { person: PersonSummary, invite_url: z.string(), expires_at: z.string(), link_delivery: z.literal('manual') },
  }, ({ manager, request_id, ...input }) => adminOnce(kit, 'invite_person', request_id, async () => {
    const create = async (managerId: string | null) => {
      const actor = await freshActor(kit)
      const created = await inviteUser(ctx.db, actor, CreateUserInput.parse({ login: input.login, firstName: input.first_name,
        lastName: input.last_name, managerId, jobTitle: input.job_title, unitId: input.unit_id, officeId: input.office_id,
        divisionScope: input.division_scope, divisionIds: input.division_ids, isAdmin: input.is_admin }), { publicUrl: ctx.publicUrl })
      directoryChanged()
      return ok(`Приглашение создано.\n${personSummaryText(created.user)}\nПередайте человеку ссылку вручную: ${created.inviteUrl}\nДействует до expires_at=${created.expiresAt}; link_delivery=manual. Письмо не отправлено.`, {
        person: summary(created.user), invite_url: created.inviteUrl, expires_at: created.expiresAt, link_delivery: 'manual',
      })
    }
    return manager ? withPerson(kit, manager, create) : create(null)
  }))

  defineTool(server, kit, 'update_person_profile', {
    title: 'Изменить профиль сотрудника', description: 'Исправить только названные поля карточки. Права, структура и контакты этим инструментом не меняются. Действуют те же ограничения своей карточки, собственника и руководителей, что в приложении.',
    strictInput: true, annotations: WRITE,
    input: { person: personField, first_name: UpdateUserInput.shape.firstName, last_name: UpdateUserInput.shape.lastName,
      job_title: UpdateUserInput.shape.jobTitle, birth_date: UpdateUserInput.shape.birthDate,
      work_schedule: UpdateUserInput.shape.workSchedule.unwrap().unwrap().strict().nullable().optional(), request_id: requestIdField }, output: { person: PersonSummary },
  }, ({ person, request_id, ...input }) => adminOnce(kit, 'update_person_profile', request_id, () => withPerson(kit, person, async id => {
    const patch = UpdateUserInput.parse({ firstName: input.first_name, lastName: input.last_name, jobTitle: input.job_title,
      birthDate: input.birth_date, workSchedule: input.work_schedule })
    const user = await updateUser(ctx.db, await freshActor(kit), id, patch)
    return changedPerson(kit, user)
  })))

  defineTool(server, kit, 'update_person_structure', {
    title: 'Изменить место сотрудника в структуре', description: 'Изменить руководителя, отдел, офис или принадлежность подразделениям. Передавайте только названные поля. Идентификаторы справочников берите из get_context, не спрашивайте пользователя. division_scope и полный division_ids передаются вместе. Общие ограничения дерева и глав отделов сохраняются.',
    strictInput: true, annotations: WRITE,
    input: { person: personField, manager: personField.optional(), unit_id: nullableId, office_id: nullableId,
      is_direction_root: z.boolean().optional().describe('Отдельное направление. Доступно собственнику и администратору'),
      division_scope: z.enum(['unspecified', 'selected', 'all']).optional(), division_ids: UpdateUserInput.shape.divisionIds, request_id: requestIdField },
    output: { person: PersonSummary },
  }, ({ person, manager, request_id, ...input }) => adminOnce(kit, 'update_person_structure', request_id, () => withPerson(kit, person, async id => {
    const move = async (managerId?: string) => {
      const patch = UpdateUserInput.parse({ managerId, unitId: input.unit_id, officeId: input.office_id,
        isDirectionRoot: input.is_direction_root,
        divisionScope: input.division_scope, divisionIds: input.division_ids })
      return changedPerson(kit, await updateUser(ctx.db, await freshActor(kit), id, patch))
    }
    return manager ? withPerson(kit, manager, move) : move()
  })))

  defineTool(server, kit, 'set_person_rights', {
    title: 'Изменить личные права', description: 'Передавайте только изменяемые права. true/false задаёт личное значение, null восстанавливает наследование. Для видимости задач передайте task_visibility: inherit (как у отдела), default (обычный доступ), selected (выборочно) или all (вся компания). В selected передайте полный список ID отделов и офисов из get_context. Старое поле rights.see_all_tasks заменяет весь выбор и несовместимо с task_visibility. Действуют ограничения выдачи прав в приложении.',
    strictInput: true, annotations: DESTRUCTIVE,
    input: { person: personField, rights: z.partialRecord(right, z.boolean().nullable()).optional(),
      task_visibility: TaskVisibility.optional(), request_id: requestIdField }, output: { rights: RightsOut },
  }, ({ person, rights, task_visibility, request_id }) => adminOnce(kit, 'set_person_rights', request_id, () => withPerson(kit, person, async (id, dir) => {
    const taskVisibility = task_visibility?.mode === 'selected'
      ? { mode: task_visibility.mode, scope: { unitIds: task_visibility.scope.unit_ids, officeIds: task_visibility.scope.office_ids } }
      : task_visibility
    const input = SetPersonRightsInput.parse({ rights: rights ?? (taskVisibility ? {} : undefined), taskVisibility })
    const result = await setPersonRights(ctx.db, await freshActor(kit), id, input)
    directoryChanged()
    await resyncPeople(kit, [id], input.taskVisibility !== undefined || input.rights.see_all_tasks !== undefined)
    return ok(`Личные права сотрудника обновлены.\n${personRightsText(result, dir)}`, { rights: rightsOut(result) })
  })))

  defineTool(server, kit, 'set_person_admin', {
    title: 'Назначить или снять администратора', description: 'Только текущий собственник может назначить или снять администратора. Сохраняются запреты своей роли, роли собственника и последнего администратора. Набор отдельных прав не заменяет этот статус.',
    strictInput: true, annotations: DESTRUCTIVE,
    input: { person: personField, is_admin: z.boolean(), request_id: requestIdField }, output: { person: PersonSummary },
  }, ({ person, is_admin, request_id }) => adminOnce(kit, 'set_person_admin', request_id, () => withPerson(kit, person, async id => {
    const actor = await freshActor(kit)
    if (actor.role !== 'owner') throw apiError(403, 'forbidden')
    return changedPerson(kit, await updateUser(ctx.db, actor, id, { isAdmin: is_admin }))
  })))

  for (const action of ['block', 'unblock'] as const) {
    const name = `${action}_person`
    defineTool(server, kit, name, {
      title: action === 'block' ? 'Отключить сотрудника' : 'Вернуть сотрудника',
      description: action === 'block' ? 'Отключить сотрудника по общим правилам приложения. Нельзя отключать себя, последнего администратора, действующего главу отдела или человека с активными подчинёнными. Право блокировки не равно статусу администратора.'
        : 'Вернуть отключённого сотрудника по общим правилам приложения. Руководитель должен быть активным. Пароль, приглашение и права этим действием не меняются.',
      strictInput: true, annotations: DESTRUCTIVE, input: { person: personField, request_id: requestIdField }, output: { person: PersonSummary },
    }, ({ person, request_id }) => adminOnce(kit, name, request_id, () => withPerson(kit, person, async id => {
      const user = await (action === 'block' ? disableUser : unblockUser)(ctx.db, await freshActor(kit), id)
      directoryChanged()
      if (action === 'block') await closePeople(kit, [id])
      return ok(`${action === 'block' ? 'Сотрудник отключён.' : 'Сотрудник возвращён.'}\n${personSummaryText(user)}`, { person: summary(user) })
    })))
  }

  for (const action of ['reissue_person_invite', 'issue_person_password_link'] as const) {
    defineTool(server, kit, action, {
      title: action === 'reissue_person_invite' ? 'Новая ссылка приглашения или сброс входа' : 'Ссылка для нового пароля',
      description: (action === 'reissue_person_invite' ? 'До первого входа — новая ссылка приглашения; для использованной учётки — полный сброс доступа только реальным администратором или собственником. Старые способы входа отзываются.'
        : 'Выдать ссылку установки нового пароля для использованной учётки. Только реальный администратор или собственник. Сама выдача не отзывает входы, 2FA или MCP.')
        + ' Ссылка показана только успешному оператору один раз, передайте её вручную. Письмо не отправляется. Повтор прежнего request_id возвращает квитанцию без ссылки; для осознанной новой выдачи нужен новый request_id.',
      strictInput: true, annotations: DESTRUCTIVE, input: { person: personField, request_id: requestIdField }, output: LinkOut,
    }, ({ person, request_id }) => adminOnce(kit, action, request_id, () => withPerson(kit, person, async id => {
      const actor = await freshActor(kit)
      const link = await (action === 'reissue_person_invite' ? reissueInvite : issuePasswordLink)(ctx.db, actor, id, { publicUrl: ctx.publicUrl })
      if (action === 'reissue_person_invite') await closePeople(kit, [id])
      return ok(`Ссылка создана для person_id=${id}. Передайте её человеку вручную: ${link.inviteUrl}\nДействует до expires_at=${link.expiresAt}; link_delivery=manual. Письмо не отправлено.`, {
        person_id: id, invite_url: link.inviteUrl, expires_at: link.expiresAt, link_delivery: 'manual',
      })
    })))
  }

  defineTool(server, kit, 'revoke_pending_invite', {
    title: 'Отозвать ожидающее приглашение', description: 'Отозвать конкретную ещё действующую ссылку регистрации из list_pending_invites. Не отключает учётку. Использованную, истёкшую или заменённую ссылку отозвать нельзя.',
    strictInput: true, annotations: DESTRUCTIVE, input: { invite_id: z.uuid(), request_id: requestIdField }, output: { revoked: z.literal(true) },
  }, ({ invite_id, request_id }) => adminOnce(kit, 'revoke_pending_invite', request_id, async () => {
    await revokePendingInvite(ctx.db, await freshActor(kit), invite_id)
    return ok(`Приглашение invite_id=${invite_id} отозвано (revoked=true).`, { revoked: true })
  }))

  defineTool(server, kit, 'revoke_person_web_sessions', {
    title: 'Сбросить web-сессии сотрудника', description: 'Только реальный администратор или собственник. Завершить прежние web-сессии и их push/live. Не меняет пароль, 2FA, Telegram или MCP. Успешный новый вход после сброса сохраняется. Себе применять нельзя.',
    strictInput: true, annotations: DESTRUCTIVE, input: { person: personField, request_id: requestIdField }, output: { person_id: z.string(), revoked_sessions: z.number().int().min(0) },
  }, ({ person, request_id }) => adminOnce(kit, 'revoke_person_web_sessions', request_id, () => withPerson(kit, person, async id => {
    const removed = await revokeUserWebSessions(ctx.db, await freshActor(kit), id)
    liveHub.closeSessions(removed)
    return ok(`Прежних web-сессий сотрудника person_id=${id} завершено: ${removed.length} (revoked_sessions=${removed.length}).`, { person_id: id, revoked_sessions: removed.length })
  })))

  const ownershipContext = async () => {
    if (!ctx.credential || !ctx.services.ownership) throw apiError(401, 'unauthorized')
    const actor: ServiceActor = await freshActor(kit)
    return { actor, credential: ctx.credential, ip: ctx.ip ?? null }
  }
  defineTool(server, kit, 'preview_owner_transfer', {
    title: 'Предварительный просмотр передачи собственника', description: 'Только текущий собственник. Показывает точные изменения ролей, прав и дерева и конфликты глав отделов. Ничего не меняет. После явного согласия на этот план вызовите confirm_owner_transfer с proof и текущим кодом 2FA либо резервным кодом. При другом подключении или изменении данных нужен новый просмотр.',
    strictInput: true, annotations: READ_ONLY, input: { person: personField }, output: { preview: OwnershipPreview },
  }, ({ person }) => withPerson(kit, person, async id => {
    const context = await ownershipContext()
    // The legacy MCP output is strict and intentionally retains its sparse-delta contract.
    const { treeSnapshot: _treeSnapshot, ...preview } = await ctx.services.ownership!.preview(context, { targetUserId: id })
    return ok(ownershipPreviewText(preview), { preview })
  }))
  defineTool(server, kit, 'confirm_owner_transfer', {
    title: 'Подтвердить передачу собственника', description: 'Выполнить явно согласованный план preview_owner_transfer с тем же подключением и целью. Передайте preview_token и ровно один текущий code 2FA или recovery_code; не сохраняйте коды в комментариях. Только текущий собственник. При stale_preview получите и согласуйте новый просмотр. Повтор после обрыва — прежний request_id.',
    strictInput: true, annotations: DESTRUCTIVE,
    input: { person: personField, preview_token: z.string().min(1).max(1000), code: z.string().trim().regex(/^\d{6}$/).optional(),
      recovery_code: z.string().trim().min(1).max(64).optional(), request_id: requestIdField }, output: { transferred: z.literal(true) },
  }, ({ person, preview_token, code, recovery_code, request_id }) => adminOnce(kit, 'confirm_owner_transfer', request_id, () => withPerson(kit, person, async id => {
    const input = ConfirmOwnershipInput.parse({ targetUserId: id, previewToken: preview_token, code, recoveryCode: recovery_code })
    const context = await ownershipContext()
    await ctx.services.ownership!.confirm(context, input)
    directoryChanged(); liveHub.broadcast({ type: 'tasks.resync' })
    return ok(`Роль собственника передана сотруднику person_id=${id} по согласованному плану (transferred=true).`, { transferred: true })
  })))
}
