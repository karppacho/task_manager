/** Only a missing actor at the route guard proves that the requested operation has not run. */
export const AUTH_NOT_EXECUTED_HEADER = 'x-tm-auth-not-executed'

/** Server-only proof for SESSION_START replies; unrelated to whether a domain operation ran. */
export const AUTH_COOKIE_STATE_HEADER = 'x-tm-auth-cookie-state'
export type AuthCookieState = 'issued' | 'unchanged'

/** POST /api/auth/refresh: identity proof for the existing web/PWA session, never a new sign-in. */
export interface WebRefreshResponse {
  userId: string
  /** Stable web-session family ID; access and refresh tokens stay in HttpOnly cookies. */
  sessionId: string
}
