// Mirrors the server policy (apps/server/src/auth/password.ts) for instant feedback; the server still decides. Shared by the pages that
// set a password: the invitation (InvitePage) and the new password (PasswordPage).
export const MIN_PASSWORD = 10

/** What is wrong with a password and its repeat, in words for the person; null when nothing. */
export function localPasswordProblem(password: string, repeat: string, login: string): string | null {
  if (password.length < MIN_PASSWORD) return `Пароль должен быть не короче ${MIN_PASSWORD} символов.`
  if (password.trim().toLowerCase() === login.toLowerCase()) return 'Пароль не должен совпадать с логином.'
  if (password !== repeat) return 'Пароли не совпадают.'
  return null
}
