import { z } from 'zod'
import type { UserDto } from '@task-manager/shared/model'
import { FormError } from '../../api/errors'
import { request } from '../../api/http'
import { endSession, sessionEpoch } from '../../pwa/session'
import { recoveryApi, type Factor } from '../recovery/api'

export interface OwnPasswordStatus { passwordSet: boolean; totpEnabled: boolean }
export type OwnPasswordChange = { currentPassword: string; newPassword: string } & Partial<Factor>
export interface OwnPasswordChanged { ok: true; reauthenticationRequired: true }
export interface OwnPasswordClient {
  stamp(): string
  epoch(): string
  subscribe(listener: () => void): () => void
  me(): Promise<UserDto>
  status(): Promise<OwnPasswordStatus>
  change(input: OwnPasswordChange, onConfirmed?: (result: OwnPasswordChanged) => void): Promise<OwnPasswordChanged>
  end(epoch: string): void
}
const Status = z.object({ passwordSet: z.boolean(), totpEnabled: z.boolean() }).strict()
const Changed = z.object({ ok: z.literal(true), reauthenticationRequired: z.literal(true) }).strict()
const Input = z.object({
  currentPassword: z.string().min(1).max(1024), newPassword: z.string().max(4096),
  code: z.string().trim().regex(/^\d{6}$/).optional(), recoveryCode: z.string().trim().min(1).max(64).optional(),
}).strict().refine(value => !(value.code !== undefined && value.recoveryCode !== undefined))
export class UnconfirmedOwnPasswordResult extends Error {
  constructor() { super('Password change result was not confirmed') }
}
export function confirmedOwnPasswordChanged(value: unknown): OwnPasswordChanged {
  const parsed = Changed.safeParse(value)
  if (!parsed.success) throw new UnconfirmedOwnPasswordResult()
  return parsed.data
}
export const ownPasswordApi: OwnPasswordClient = {
  stamp: recoveryApi.stamp,
  epoch: sessionEpoch,
  subscribe: listener => recoveryApi.subscribe(listener),
  me: recoveryApi.me,
  async status() {
    const result = Status.safeParse(await request<unknown>('GET', '/auth/own-password'))
    if (!result.success) throw new UnconfirmedOwnPasswordResult()
    return result.data
  },
  async change(input, onConfirmed) {
    const parsed = Input.safeParse(input)
    if (!parsed.success) throw new FormError('Проверьте текущий пароль и способ подтверждения.')
    return confirmedOwnPasswordChanged(await request<unknown>('POST', '/auth/own-password', parsed.data, {
      onResponse: value => { const result = confirmedOwnPasswordChanged(value); onConfirmed?.(result) },
    }))
  },
  end: epoch => endSession(false, true, epoch),
}
