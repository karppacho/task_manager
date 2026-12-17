import {
  AcceptInviteInput,
  ChangePasswordInput,
  LoginInput,
  VerifyInput,
  type AcceptInviteResponse,
  type DirectoryResponse,
  type InviteInfo,
  type LoginResponse,
  type MeResponse,
  type PasswordLinkInfo,
  type WebRefreshResponse,
} from '@task-manager/shared/model'
import { and, desc, eq, isNull } from 'drizzle-orm'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  otpauthUri,
  parseEncryptionKey,
  PASSWORD_PROBLEM_MESSAGES,
  validatePasswordPolicy,
  verifyPassword,
  verifyPasswordDummy,
  verifyTotp,
} from '../../auth'
import type { Db } from '../../db/client'
import { webTokenKey } from '../../auth/web-tokens'
import { chatReads, invites, recoveryCodes, userJobTitles, users } from '../../db/schema'
import { apiError } from '../../http/errors'
import { clearSessionCookie, REFRESH_COOKIE, requireActor, SESSION_COOKIE, setSessionCookie } from '../../http/session'
import { liveHub } from '../chats/hub'
import { projectDirectory } from '../org/org'
import { offerAtFirstEntry } from '../onboarding/service'
import type { ModuleOptions } from '../types'
import { createChallenge, passwordFingerprint, readChallenge } from './challenge'
import { changePasswordByLink, findOpenPasswordLink } from './password-link'
import {
  createSession,
  findOpenInvite,
  findUserById,
  findUserByLogin,
  loadDirectory,
  loginThrottle,
  recordLoginAttempt,
  loadUserDto,
  verifySecondFactor,
  type ClientMeta,
} from './service'
import { meDto } from '../rights/actor'
import { closeWebSessions } from './web-sessions'
import { refreshWebSession, revokeWebSessionByCredentials } from './web-refresh'
import { ownPasswordRoutes } from './own-password-routes'

const TokenParams = z.object({ token: z.string().min(1).max(256) })
const RefreshBinding = z.object({
  'x-tm-expected-user': z.uuid().optional(),
  'x-tm-expected-session': z.uuid().optional(),
})

const INVALID_CREDENTIALS = 'Неверный логин или пароль'
const INVALID_CODE = 'Неверный код'

function clientMeta(request: FastifyRequest): ClientMeta {
  const userAgent = request.headers['user-agent']
  return { userAgent: typeof userAgent === 'string' ? userAgent : null, ip: request.ip || null }
}

async function assertNotThrottled(db: Db, login: string, ip: string | null, now: number): Promise<void> {
  const decision = await loginThrottle(db, login, ip, now)
  if (!decision.allowed) {
    throw apiError(429, 'throttled', { message: 'Слишком много попыток, попробуйте позже', retryAfterMs: decision.retryAfterMs })
  }
}

/** Login with 2FA, accepting invites, a new password by link, directory; people management lives in modules/people. Routes: packages/shared/src/model/api.ts. */
export const authRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  await app.register(ownPasswordRoutes, { db, config })
  const encryptionKey = config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null
  if (!encryptionKey) app.log.warn('TOTP_ENCRYPTION_KEY is not set: login and invites will fail')
  const key = (): Buffer => {
    if (!encryptionKey) throw new Error('TOTP_ENCRYPTION_KEY is not configured')
    return encryptionKey
  }
  const secureCookie = config.NODE_ENV === 'production'
  const refreshKey = encryptionKey ? webTokenKey(encryptionKey) : null
  const webKey = (): Buffer => {
    if (!refreshKey) throw new Error('TOTP_ENCRYPTION_KEY is not configured')
    return refreshKey
  }
  const webCookies = (request: FastifyRequest) => ({ refreshToken: request.cookies[REFRESH_COOKIE], legacyToken: request.cookies[SESSION_COOKIE] })

  // ---------- login ----------

  app.post('/auth/login', async (request): Promise<LoginResponse> => {
    const input = LoginInput.parse(request.body)
    const now = Date.now()
    const ip = request.ip || null
    await assertNotThrottled(db, input.login, ip, now)

    const user = await findUserByLogin(db, input.login)
    // Unknown, disabled and not-yet-onboarded users cost the same argon2 run as a wrong password.
    const usable = user && !user.disabledAt && user.totpEnabled && user.passwordHash ? user : null
    const ok = usable
      ? await verifyPassword(usable.passwordHash!, input.password)
      : await verifyPasswordDummy(input.password)
    if (!usable || !ok) {
      await recordLoginAttempt(db, input.login, ip, false, now)
      throw apiError(401, 'invalid_credentials', { message: INVALID_CREDENTIALS })
    }
    return { challenge: createChallenge(usable.id, usable.passwordHash!, key(), now) }
  })

  app.post('/auth/verify', async (request, reply): Promise<MeResponse> => {
    const input = VerifyInput.parse(request.body)
    const now = Date.now()
    const ip = request.ip || null
    const expired = () => apiError(401, 'challenge_expired', { message: 'Время на ввод кода истекло, войдите заново' })

    const challenge = readChallenge(input.challenge, key(), now)
    if (!challenge) throw expired()
    const user = await findUserById(db, challenge.userId)
    if (!user || user.disabledAt || !user.totpEnabled || !user.passwordHash) throw expired()
    if (passwordFingerprint(user.passwordHash) !== challenge.passwordFingerprint) throw expired()
    const passwordHash = user.passwordHash

    await assertNotThrottled(db, user.login, ip, now)
    const secret = user.totpSecretEnc ? decryptSecret(user.totpSecretEnc, key()) : null
    const ok = await verifySecondFactor(db, user, secret, input, now)
    if (!ok) {
      await recordLoginAttempt(db, user.login, ip, false, now)
      throw apiError(401, 'invalid_code', { message: INVALID_CODE })
    }

    // Hold the person FOR UPDATE before session issuance, like all-device revocation. A login before an administrative reset
    // is cut with the old sessions; one after a web-only reset may succeed with the retained password and 2FA. Blocking and full
    // access/password resets are still checked by the conditional update and the challenge's password fingerprint.
    const entered = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')
      const [signedIn] = await tx
        .update(users)
        .set({ lastLoginAt: new Date(now) })
        .where(and(eq(users.id, user.id), isNull(users.disabledAt), eq(users.passwordHash, passwordHash)))
        .returning()
      if (!signedIn) return null
      // The very first entry with the tours on (an account given a password without an invite): the welcome is due (wave D). In
      // the same transaction as the entry: should the offer fail, the entry is not marked either, and the next sign-in is still the first one.
      if (user.lastLoginAt === null && config.HELP_TOURS) await offerAtFirstEntry(tx, user.id)
      // Credential lifetimes start at issuance, after every lock/welcome write; validation keeps its request clock.
      return { signedIn, token: await createSession(tx, user.id, clientMeta(request), webKey()) }
    })
    if (!entered) throw expired()
    await recordLoginAttempt(db, user.login, ip, true, now)
    const me = await meDto(db, entered.signedIn)
    setSessionCookie(reply, entered.token, secureCookie)
    return { me }
  })

  // Refresh changes credentials within the same identity; it must not create a PWA epoch or clear its offline cache.
  // Deploy with the client refresh queue (package39), which serializes Set-Cookie exchanges with login and logout.
  app.post('/auth/refresh', async (request, reply): Promise<WebRefreshResponse> => {
    reply.header('Cache-Control', 'no-store')
    const binding = RefreshBinding.parse(request.headers)
    const result = await refreshWebSession(db, webKey(), { ...webCookies(request),
      expectedUserId: binding['x-tm-expected-user'], expectedSessionId: binding['x-tm-expected-session'] })
    if (result.kind === 'unauthorized') {
      liveHub.closeSessions(result.removedSessionIds)
      // A failed/old response must not erase a newer sign-in's cookies.
      throw apiError(401, 'unauthorized')
    }
    setSessionCookie(reply, result.credentials, secureCookie)
    return { userId: result.credentials.userId, sessionId: result.credentials.sessionId }
  })

  // Idempotent: without proof it still clears the browser's cookies. A valid refresh can revoke expired access too.
  app.post('/auth/logout', async (request, reply) => {
    const result = await revokeWebSessionByCredentials(db, request.actor, webCookies(request), false)
    if (result.mismatched) throw apiError(401, 'unauthorized')
    liveHub.closeSessions(result.removedSessionIds)
    clearSessionCookie(reply)
    return reply.code(204).send()
  })

  app.post('/auth/logout-all', async (request, reply) => {
    const result = await revokeWebSessionByCredentials(db, request.actor, webCookies(request), true)
    if (result.mismatched) throw apiError(401, 'unauthorized')
    liveHub.closeSessions(result.removedSessionIds)
    if (!result.authorized) throw apiError(401, 'unauthorized')
    clearSessionCookie(reply)
    return reply.code(204).send()
  })

  app.get('/auth/me', async (request): Promise<MeResponse> => {
    const actor = requireActor(request)
    const user = await findUserById(db, actor.id)
    if (!user) throw apiError(401, 'unauthorized')
    return { me: { ...await loadUserDto(db, user), rights: [...actor.rights] } }
  })

  // ---------- invites ----------

  // The answer carries the secret of the app on the first opening: no cache anywhere keeps it (review R1).
  app.get('/invites/:token', async (request, reply): Promise<InviteInfo> => {
    reply.header('Cache-Control', 'no-store')
    const { token } = TokenParams.parse(request.params)
    const found = await findOpenInvite(db, token, new Date())
    if (!found) throw apiError(410, 'invite_invalid', { message: 'Ссылка-приглашение недействительна или устарела' })
    const { user } = found

    let secretEnc = user.totpSecretEnc
    if (!secretEnc) {
      // Conditional write: two tabs opening the link at once end up with the same secret.
      const [row] = await db
        .update(users)
        .set({ totpSecretEnc: encryptSecret(generateTotpSecret(), key()), totpEnabled: false })
        .where(and(eq(users.id, user.id), isNull(users.totpSecretEnc)))
        .returning({ totpSecretEnc: users.totpSecretEnc })
      secretEnc = row?.totpSecretEnc ?? (await findUserById(db, user.id))?.totpSecretEnc ?? null
      if (!secretEnc) throw apiError(410, 'invite_invalid')
    }
    const secret = decryptSecret(secretEnc, key())
    return {
      login: user.login,
      firstName: user.firstName,
      lastName: user.lastName,
      jobTitle: user.jobTitle,
      totpSecret: secret,
      otpauthUri: otpauthUri({ secret, account: user.login }),
    }
  })

  app.post('/invites/:token/accept', async (request, reply): Promise<AcceptInviteResponse> => {
    const { token } = TokenParams.parse(request.params)
    const input = AcceptInviteInput.parse(request.body)
    const now = new Date()
    const invalid = () => apiError(410, 'invite_invalid', { message: 'Ссылка-приглашение недействительна или устарела' })

    const found = await findOpenInvite(db, token, now)
    if (!found) throw invalid()
    const { invite, user } = found
    // The 6-digit code is guessable in principle, so wrong codes count against the same limits as login.
    const ip = request.ip || null
    await assertNotThrottled(db, user.login, ip, now.getTime())

    const problems = validatePasswordPolicy(input.password, { login: user.login })
    if (problems.length > 0) {
      throw apiError(400, 'weak_password', {
        message: problems.map((problem) => PASSWORD_PROBLEM_MESSAGES[problem]).join('. '),
        details: problems,
      })
    }
    const secretEnc = user.totpSecretEnc
    if (!secretEnc) throw apiError(400, 'invalid_code', { message: 'Сначала откройте ссылку и добавьте ключ в приложение' })
    const step = verifyTotp(decryptSecret(secretEnc, key()), input.code, now.getTime(), { lastUsedStep: user.totpLastStep })
    if (step === null) {
      await recordLoginAttempt(db, user.login, ip, false, now.getTime())
      throw apiError(400, 'invalid_code', { message: INVALID_CODE })
    }

    const passwordHash = await hashPassword(input.password)
    const recovery = generateRecoveryCodes()
    const result = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')
      // The person's row comes first, then the invitation: «Отключить» holds every user row and only then deletes the unused
      // invitations, so an acceptance that took the invitation first and then waited for the person would deadlock with it (40P01).
      // Guarded by the secret the code was checked against, in case of a concurrent reset, and by the block.
      const [row] = await tx
        .update(users)
        .set({
          passwordHash,
          totpEnabled: true,
          totpLastStep: step,
          jobTitle: input.jobTitle,
          // Empty registration fields keep the current columns, including a profile edit committed while acceptance waited.
          phone: input.phone ?? users.phone,
          email: input.email ?? users.email,
          birthDate: input.birthDate ?? users.birthDate,
          lastLoginAt: now,
        })
        .where(and(eq(users.id, user.id), eq(users.totpSecretEnc, secretEnc), isNull(users.disabledAt)))
        .returning()
      if (!row) throw invalid()
      const used = await tx
        .update(invites)
        .set({ usedAt: now })
        .where(and(eq(invites.id, invite.id), isNull(invites.usedAt)))
        .returning({ id: invites.id })
      if (used.length === 0) throw invalid()
      // Registering is the very first entry; a reset of someone who has signed in before is not. With the tours on, the welcome is
      // due on the main screen (wave D).
      if (user.lastLoginAt === null && config.HELP_TOURS) await offerAtFirstEntry(tx, user.id)
      // The person's own entry opens the history; registering again after a reset adds one only if the title changed.
      const [latest] = await tx
        .select({ title: userJobTitles.title })
        .from(userJobTitles)
        .where(eq(userJobTitles.userId, user.id))
        .orderBy(desc(userJobTitles.changedAt))
        .limit(1)
      if (latest?.title !== input.jobTitle) {
        await tx.insert(userJobTitles).values({ userId: user.id, title: input.jobTitle, changedBy: null, changedAt: now })
      }
      await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, user.id))
      await tx.insert(recoveryCodes).values(recovery.hashes.map((codeHash) => ({ userId: user.id, codeHash })))
      const removed = await closeWebSessions(tx, user.id)
      // A newcomer starts with the general chat read: its history is not news to them. A reset keeps the old marker.
      await tx.insert(chatReads).values({ userId: user.id, chatKey: 'general', lastReadAt: now }).onConflictDoNothing()
      const sessionToken = await createSession(tx, user.id, clientMeta(request), webKey())
      return { row, sessionToken, removed }
    })

    liveHub.closeSessions(result.removed)
    liveHub.broadcast({ type: 'directory.changed' })
    const me = await meDto(db, result.row)
    setSessionCookie(reply, result.sessionToken, secureCookie)
    return { me, recoveryCodes: recovery.codes }
  })

  // ---------- «Новый пароль»: the link an administrator gives to someone who forgot the password ----------

  const passwordLinkGone = (message = 'Ссылка для нового пароля недействительна или устарела') => apiError(410, 'invite_invalid', { message })

  // Whom the link is for and nothing more: the invitation shows the secret of the app on its first opening, this one shows none.
  app.get('/auth/password/:token', async (request, reply): Promise<PasswordLinkInfo> => {
    reply.header('Cache-Control', 'no-store')
    const { token } = TokenParams.parse(request.params)
    const found = await findOpenPasswordLink(db, token, new Date())
    if (!found) throw passwordLinkGone()
    const { user } = found
    return { login: user.login, firstName: user.firstName, lastName: user.lastName }
  })

  app.post('/auth/password/:token', async (request, reply): Promise<MeResponse> => {
    const { token } = TokenParams.parse(request.params)
    const input = ChangePasswordInput.parse(request.body)
    const now = new Date()
    const ip = request.ip || null

    const found = await findOpenPasswordLink(db, token, now)
    if (!found) throw passwordLinkGone()
    const { link, user } = found
    // The link replaces the password, so a wrong code typed at it counts against the limits of the sign-in (by login and by address)
    // as well as against the five of the link itself: the link must not be a second, unguarded way to guess codes.
    await assertNotThrottled(db, user.login, ip, now.getTime())

    // The password first, so that a weak one does not spend the code.
    const problems = validatePasswordPolicy(input.password, { login: user.login })
    if (problems.length > 0) {
      throw apiError(400, 'weak_password', {
        message: problems.map((problem) => PASSWORD_PROBLEM_MESSAGES[problem]).join('. '),
        details: problems,
      })
    }
    if (!user.totpSecretEnc) throw passwordLinkGone()
    const passwordHash = await hashPassword(input.password)
    const result = await changePasswordByLink(db, {
      linkId: link.id,
      userId: user.id,
      secretEnc: user.totpSecretEnc,
      secret: decryptSecret(user.totpSecretEnc, key()),
      passwordHash,
      webKey: webKey(),
      code: input.code,
      recoveryCode: input.recoveryCode,
      meta: clientMeta(request),
      now,
      offerWelcome: user.lastLoginAt === null && config.HELP_TOURS,
    })

    if (result.kind === 'gone') throw passwordLinkGone()
    if (result.kind === 'wrong_code') {
      await recordLoginAttempt(db, user.login, ip, false, now.getTime())
      // The fifth wrong code burned the link: say so, as the person has nothing left to type the code into.
      if (result.burned) throw passwordLinkGone('Неверный код. Ссылка больше не действует: попросите администратора выдать новую')
      throw apiError(400, 'invalid_code', { message: INVALID_CODE })
    }
    // Their other sign-ins are gone with the sessions: the open live channels close now, not at the next heartbeat.
    liveHub.closeSessions(result.removedSessionIds)
    const me = await meDto(db, result.user)
    setSessionCookie(reply, result.sessionToken, secureCookie)
    return { me }
  })

  // ---------- directory ----------

  app.get('/directory', async (request): Promise<DirectoryResponse> => {
    const actor = requireActor(request)
    return projectDirectory(await loadDirectory(db), actor.id)
  })
}
