import { z } from 'zod'
import { RecoveryEmailAddress } from './recovery-email'

/** Public endpoints: POST /api/auth/password-recovery/{request,inspect,confirm}. */
export const RequestPasswordRecoveryInput = z.object({ email: RecoveryEmailAddress }).strict()
export type RequestPasswordRecoveryInput = z.infer<typeof RequestPasswordRecoveryInput>

const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const InspectPasswordRecoveryInput = z.object({ token }).strict()
export type InspectPasswordRecoveryInput = z.infer<typeof InspectPasswordRecoveryInput>

export const ConfirmPasswordRecoveryInput = z.object({
  token,
  password: z.string().min(1).max(256),
  code: z.string().trim().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().trim().min(1).max(64).optional(),
}).strict().refine((input) => Boolean(input.code) !== Boolean(input.recoveryCode), {
  message: 'Нужен либо код из приложения, либо резервный код',
})
export type ConfirmPasswordRecoveryInput = z.infer<typeof ConfirmPasswordRecoveryInput>

/** Accepted for processing, for every address. This does not claim an account exists or that mail was delivered. */
export interface PasswordRecoveryRequested { accepted: true }

/** Only a holder of a live email proof can inspect it; login is needed by the shared password policy. */
export interface PasswordRecoveryInfo { login: string; expiresAt: string }
