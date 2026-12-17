import { z } from 'zod'

/** Private recovery contact; independent of the ordinary, publicly visible profile email. */
export const RecoveryEmailAddress = z.string().trim().max(254).pipe(z.email()).transform((email) => email.toLowerCase())

const secondFactor = {
  code: z.string().trim().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().trim().min(1).max(64).optional(),
}
const hasOneFactor = (input: { code?: string; recoveryCode?: string }) => Boolean(input.code) !== Boolean(input.recoveryCode)

/** POST /api/auth/recovery-email/request: own live web session and the existing second factor. */
export const RequestRecoveryEmailInput = z.object({ email: RecoveryEmailAddress, ...secondFactor }).strict().refine(hasOneFactor, {
  message: 'Нужен либо код из приложения, либо резервный код',
})
export type RequestRecoveryEmailInput = z.infer<typeof RequestRecoveryEmailInput>

/** POST /api/auth/recovery-email/confirm: own live session; token from the email fragment goes in the body, never the URL. */
export const ConfirmRecoveryEmailInput = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict()
export type ConfirmRecoveryEmailInput = z.infer<typeof ConfirmRecoveryEmailInput>

/** POST /api/auth/recovery-email/remove: own live web session and second factor. Also invalidates any pending address. */
export const RemoveRecoveryEmailInput = z.object(secondFactor).strict().refine(hasOneFactor, {
  message: 'Нужен либо код из приложения, либо резервный код',
})
export type RemoveRecoveryEmailInput = z.infer<typeof RemoveRecoveryEmailInput>

/** GET /api/auth/recovery-email. This DTO is never part of directory, People, Pulse or MCP. */
export interface RecoveryEmailStatus {
  configured: boolean
  verifiedEmail: string | null
  verifiedAt: string | null
  pendingEmail: string | null
  expiresAt: string | null
}

/** SMTP accepted the message; receipt by the addressee is not claimed. No token is returned by this API. */
export interface RecoveryEmailRequested {
  accepted: true
  expiresAt: string
}
