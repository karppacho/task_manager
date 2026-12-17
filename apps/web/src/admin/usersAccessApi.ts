import { canSeeAdminSection, hasRight, type AdminUsersDto, type CreateUserInput, type CreateUserResponse, type InviteLinkResponse, type PendingInviteDto, type UserDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { ApiRequestError, request } from '../api/http'
import { peopleApi, serverApi } from '../api/server'
import type { AccessCommand, AccessData } from './usersAccessModel'

export type AccessResult = UserDto | InviteLinkResponse | CreateUserResponse | undefined
export interface UsersAccessClient {
  read(actorId: string): Promise<AccessData>
  execute(command: AccessCommand, input?: CreateUserInput): Promise<AccessResult>
}
export const usersAccessApi: UsersAccessClient = {
  async read(actorId) {
    if (DEMO) throw new Error('Управление учётными записями доступно после входа в рабочую систему.')
    const { me: viewer } = await serverApi.me()
    if (viewer.id !== actorId || viewer.disabled || !canSeeAdminSection(viewer)) throw new ApiRequestError(403, { error: 'forbidden' })
    const [registry, invites] = await Promise.all([
      request<AdminUsersDto>('GET', '/admin/users'),
      hasRight(viewer, 'invite') ? request<PendingInviteDto[]>('GET', '/invites') : Promise.resolve([]),
    ])
    return { viewer, rows: registry.users, invites }
  },
  async execute(command, input) {
    if (DEMO) throw new Error('Действие недоступно в демонстрации.')
    const id = encodeURIComponent(command.userId ?? '')
    switch (command.action) {
      case 'sessions': await request<void>('POST', `/users/${id}/revoke-sessions`); return
      case 'revoke': await request<void>('DELETE', `/invites/${encodeURIComponent(command.inviteId ?? '')}`); return
      case 'reset': case 'reinvite': return peopleApi.reinvite(command.userId!)
      case 'password': return peopleApi.passwordLink(command.userId!)
      case 'disable': return peopleApi.disable(command.userId!)
      case 'unblock': return request<UserDto>('POST', `/users/${id}/unblock`)
      case 'grant': case 'remove-admin': return peopleApi.update(command.userId!, { isAdmin: command.action === 'grant' })
      case 'invite': if (!input) throw new Error('Укажите данные сотрудника.'); return peopleApi.invite(input)
      default: throw new Error('Передача собственника требует отдельного подтверждения.')
    }
  },
}
