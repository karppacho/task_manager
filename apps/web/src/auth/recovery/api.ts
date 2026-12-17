import {
  ConfirmPasswordRecoveryInput, ConfirmRecoveryEmailInput, InspectPasswordRecoveryInput, RemoveRecoveryEmailInput,
  RequestPasswordRecoveryInput, RequestRecoveryEmailInput,
  type MeResponse, type PasswordRecoveryInfo, type PasswordRecoveryRequested, type RecoveryEmailRequested,
  type RecoveryEmailStatus, type UserDto,
} from '@task-manager/shared/model'
import { request } from '../../api/http'
import { FormError } from '../../api/errors'
import { onContentChange } from '../../personalData'
import { sessionRevision } from '../../pwa/session'

export type Factor = { code: string; recoveryCode?: never } | { code?: never; recoveryCode: string }
export class InvalidRecoveryProof extends Error {
  constructor() { super('Invalid recovery proof') }
}
export function validRecoveryProof(token: string) {
  if (!InspectPasswordRecoveryInput.safeParse({ token }).success) throw new InvalidRecoveryProof()
  return token
}
export interface RecoveryClient {
  stamp(): string
  subscribe(listener: (source?: object) => void): () => void
  changed(source: object): void
  me(): Promise<UserDto>
  requestPassword(email: string): Promise<PasswordRecoveryRequested>
  inspectPassword(token: string): Promise<PasswordRecoveryInfo>
  confirmPassword(input: ConfirmPasswordRecoveryInput): Promise<MeResponse>
  emailStatus(): Promise<RecoveryEmailStatus>
  requestEmail(input: RequestRecoveryEmailInput): Promise<RecoveryEmailRequested>
  removeEmail(input: RemoveRecoveryEmailInput): Promise<void>
  confirmEmail(token: string): Promise<void>
}
const listeners = new Set<(source?: object) => void>()
function checked<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new FormError('Проверьте заполнение полей и способ подтверждения.')
  return parsed.data
}
/** All credentials, session transitions and SW/native coordination remain owned by the existing HTTP path. */
export const recoveryApi: RecoveryClient = {
  // Authentication authority includes logout/revocation, but not this request's temporary auth-pause bookkeeping.
  // request/sessionFetch still arbitrate the full revision and owned session start.
  stamp: () => sessionRevision().split('|')[0]!,
  subscribe(listener) {
    listeners.add(listener)
    const unwatch = onContentChange(listener)
    return () => { listeners.delete(listener); unwatch() }
  },
  changed(source) { for (const listener of [...listeners]) listener(source) },
  me: async () => (await request<MeResponse>('GET', '/auth/me')).me,
  requestPassword: email => request('POST', '/auth/password-recovery/request', checked(RequestPasswordRecoveryInput, { email })),
  inspectPassword: token => request('POST', '/auth/password-recovery/inspect', { token: validRecoveryProof(token) }),
  confirmPassword: input => request('POST', '/auth/password-recovery/confirm', checked(ConfirmPasswordRecoveryInput, input)),
  emailStatus: () => request('GET', '/auth/recovery-email'),
  requestEmail: input => request('POST', '/auth/recovery-email/request', checked(RequestRecoveryEmailInput, input)),
  removeEmail: input => request('POST', '/auth/recovery-email/remove', checked(RemoveRecoveryEmailInput, input)),
  confirmEmail: token => request('POST', '/auth/recovery-email/confirm', checked(ConfirmRecoveryEmailInput, { token: validRecoveryProof(token) })),
}
