import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { generateToken, hashToken } from '../auth'
import { oauthClients, oauthCodes, oauthRequests } from '../db/schema'
import { lockActiveUser, type Tx } from '../modules/auth/service'
import type { ModuleOptions } from '../modules/types'
import {
  codeOwner,
  consumeCode,
  consumeRefreshToken,
  isAllowedRedirectUri,
  issueTokens,
  type IssuedTokens,
  pkceMatches,
  purgeExpired,
  refreshTokenOwner,
  REQUEST_TTL_MS,
  revokeToken,
  SCOPE,
} from './oauth-store'

const FORM = 'application/x-www-form-urlencoded'
const REGISTER_PER_HOUR = 30

const base = (url: string) => url.replace(/\/+$/, '')

/** Under /api: the app's service worker answers every other navigation from its cache, so the browser never got here. */
export const AUTHORIZE_PATH = '/api/oauth/authorize'

type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unsupported_grant_type'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'

function oauthError(reply: FastifyReply, status: number, error: OAuthErrorCode, description: string) {
  logRefusal(reply.request, error, description)
  return reply.code(status).header('Cache-Control', 'no-store').send({ error, error_description: description })
}

/** Every refusal goes to the log at warn: a client that fails to connect is diagnosed from there. */
function logRefusal(request: FastifyRequest, error: string, description: string) {
  let clientId: string | undefined
  for (const source of [request.query, request.body]) {
    const id = (source as { client_id?: unknown } | null | undefined)?.client_id
    if (typeof id === 'string') clientId = id.slice(0, 200)
  }
  request.log.warn({ oauth: { path: request.routeOptions.url, error, description, clientId } }, 'oauth refusal')
}

const Registration = z.object({
  redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
  client_name: z.string().trim().max(100).optional(),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(200).optional(),
})

const AuthorizeQuery = z.object({
  response_type: z.string().optional(),
  client_id: z.string().min(1).max(200),
  redirect_uri: z.string().min(1).max(2000),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/).optional(),
  code_challenge_method: z.string().optional(),
  state: z.string().max(2000).optional(),
  scope: z.string().max(200).optional(),
  resource: z.string().max(2000).optional(),
})

function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri)
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value)
  return url.toString()
}

/**
 * The OAuth 2.1 authorization server for AI assistants: discovery documents, dynamic client registration,
 * /api/oauth/authorize (stores a pending request and sends the browser to our consent page; the old /authorize
 * stays as an alias for clients registered before the move), /token, /revoke.
 * The approval itself is POST /api/oauth/requests/:id/decision (api-routes.ts), which has the login session.
 */
export const oauthRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  const issuer = base(config.PUBLIC_URL)
  const resource = `${issuer}/mcp`

  // Token and revocation endpoints are form-encoded (RFC 6749).
  app.addContentTypeParser(FORM, { parseAs: 'string', bodyLimit: 64 * 1024 }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)))
  })

  const protectedResource = async () => ({
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'Task manager',
  })
  app.get('/.well-known/oauth-protected-resource', protectedResource)
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource)

  const serverMetadata = async () => ({
    issuer,
    authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [SCOPE],
  })
  app.get('/.well-known/oauth-authorization-server', serverMetadata)

  // Anonymous registration is the standard for MCP clients; a small per-address cap keeps the table from being flooded.
  const registrations = new Map<string, { count: number; resetAt: number }>()
  app.post('/register', async (request, reply) => {
    const nowMs = Date.now()
    const slot = registrations.get(request.ip)
    if (!slot || slot.resetAt < nowMs) registrations.set(request.ip, { count: 1, resetAt: nowMs + 3_600_000 })
    else if (++slot.count > REGISTER_PER_HOUR) return oauthError(reply, 429, 'invalid_request', 'Слишком много регистраций')
    if (registrations.size > 1000) for (const [key, value] of registrations) if (value.resetAt < nowMs) registrations.delete(key)

    const parsed = Registration.safeParse(request.body)
    if (!parsed.success) return oauthError(reply, 400, 'invalid_client_metadata', 'Нужен список redirect_uris')
    const meta = parsed.data
    if (!meta.redirect_uris.every(isAllowedRedirectUri)) {
      return oauthError(reply, 400, 'invalid_redirect_uri', 'redirect_uri: нужен https (или http://localhost)')
    }
    if (meta.grant_types && !meta.grant_types.every((g) => g === 'authorization_code' || g === 'refresh_token')) {
      return oauthError(reply, 400, 'invalid_client_metadata', 'Поддерживаются authorization_code и refresh_token')
    }
    if (meta.token_endpoint_auth_method && meta.token_endpoint_auth_method !== 'none') {
      return oauthError(reply, 400, 'invalid_client_metadata', 'Поддерживается только token_endpoint_auth_method=none (PKCE)')
    }
    const clientId = randomBytes(16).toString('hex')
    const name = meta.client_name || 'Нейросеть'
    await db.insert(oauthClients).values({ clientId, name, redirectUris: meta.redirect_uris, metadata: request.body as Record<string, unknown> })
    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({
        client_id: clientId,
        client_id_issued_at: Math.floor(nowMs / 1000),
        client_name: name,
        redirect_uris: meta.redirect_uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: SCOPE,
      })
  })

  const authorize = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = AuthorizeQuery.safeParse(request.query)
    if (!parsed.success) return oauthError(reply, 400, 'invalid_request', 'Неполный запрос авторизации')
    const query = parsed.data
    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, query.client_id)).limit(1)
    if (!client) return oauthError(reply, 400, 'invalid_client', 'Неизвестный client_id')
    // Never redirect to an address that was not registered: errors are shown here instead.
    if (!client.redirectUris.includes(query.redirect_uri)) {
      return oauthError(reply, 400, 'invalid_request', 'redirect_uri не совпадает с зарегистрированным')
    }
    const back = (error: string, description: string) => {
      logRefusal(request, error, description)
      return reply.redirect(redirectWith(query.redirect_uri, { error, error_description: description, state: query.state }))
    }
    if (query.response_type !== 'code') return back('unsupported_response_type', 'Нужен response_type=code')
    if (!query.code_challenge || query.code_challenge_method !== 'S256') {
      return back('invalid_request', 'Нужен PKCE: code_challenge и code_challenge_method=S256')
    }
    const now = new Date()
    const [pending] = await db
      .insert(oauthRequests)
      .values({
        clientId: client.id,
        redirectUri: query.redirect_uri,
        state: query.state ?? null,
        codeChallenge: query.code_challenge,
        scope: query.scope ?? null,
        resource: query.resource ?? null,
        expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
      })
      .returning({ id: oauthRequests.id })
    purgeExpired(db, now).catch((error) => request.log.warn(error, 'oauth purge failed'))
    return reply.header('Cache-Control', 'no-store').redirect(`${issuer}/oauth/consent?request=${pending!.id}`)
  }
  app.get(AUTHORIZE_PATH, authorize)
  app.get('/authorize', authorize)

  const TokenBody = z.object({
    grant_type: z.string(),
    client_id: z.string().min(1).max(200).optional(),
    code: z.string().optional(),
    redirect_uri: z.string().optional(),
    code_verifier: z.string().min(43).max(128).optional(),
    refresh_token: z.string().optional(),
  })

  app.post('/token', async (request, reply) => {
    const parsed = TokenBody.safeParse(request.body)
    if (!parsed.success) return oauthError(reply, 400, 'invalid_request', 'Неполный запрос')
    const body = parsed.data
    if (!body.client_id) return oauthError(reply, 400, 'invalid_client', 'Нужен client_id')
    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, body.client_id)).limit(1)
    if (!client) return oauthError(reply, 401, 'invalid_client', 'Неизвестный client_id')
    const send = (tokens: IssuedTokens) =>
      reply
        .header('Cache-Control', 'no-store')
        .header('Pragma', 'no-cache')
        .send({
          access_token: tokens.accessToken,
          token_type: 'Bearer',
          expires_in: tokens.expiresIn,
          ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
          scope: tokens.scope,
        })

    // Both grants spend a row (the code, the refresh token) and write the new tokens in one transaction, the person's row locked
    // first (lockActiveUser). Blocking holds every user row and then deletes this person's codes and revokes their tokens: a grant
    // that wrote its row first and waited for the person afterwards would deadlock with it, and one that only looked whether the
    // person was active would write tokens that the block has already passed by. A refusal is returned, not thrown: a code
    // that failed a check stays spent.
    type Granted = { tokens: IssuedTokens } | { refused: string }

    if (body.grant_type === 'authorization_code') {
      const { code, redirect_uri: redirectUri, code_verifier: verifier } = body
      if (!code || !redirectUri || !verifier) {
        return oauthError(reply, 400, 'invalid_request', 'Нужны code, redirect_uri и code_verifier')
      }
      const granted = await db.transaction(async (tx): Promise<Granted> => {
        const ownerId = await codeOwner(tx, code)
        if (!ownerId) return { refused: 'Код недействителен или просрочен' }
        if (!(await lockActiveUser(tx, ownerId))) return { refused: 'Пользователь отключён' }
        const spent = await consumeCode(tx, code)
        if (!spent || spent.clientId !== client.id || spent.redirectUri !== redirectUri || !pkceMatches(verifier, spent.codeChallenge)) {
          return { refused: 'Код недействителен или просрочен' }
        }
        return { tokens: await issueTokens(tx, { clientRowId: client.id, userId: spent.userId, scope: spent.scope }) }
      })
      return 'refused' in granted ? oauthError(reply, 400, 'invalid_grant', granted.refused) : send(granted.tokens)
    }

    if (body.grant_type === 'refresh_token') {
      const { refresh_token: refreshToken } = body
      if (!refreshToken) return oauthError(reply, 400, 'invalid_request', 'Нужен refresh_token')
      const granted = await db.transaction(async (tx): Promise<Granted> => {
        const ownerId = await refreshTokenOwner(tx, refreshToken)
        if (!ownerId || !(await lockActiveUser(tx, ownerId))) return { refused: 'refresh_token недействителен или просрочен' }
        const old = await consumeRefreshToken(tx, refreshToken)
        if (!old || old.clientId !== client.id) return { refused: 'refresh_token недействителен или просрочен' }
        return { tokens: await issueTokens(tx, { clientRowId: client.id, userId: old.userId, scope: old.scope, authorizedAt: old.authorizedAt }) }
      })
      return 'refused' in granted ? oauthError(reply, 400, 'invalid_grant', granted.refused) : send(granted.tokens)
    }

    return oauthError(reply, 400, 'unsupported_grant_type', 'Поддерживаются authorization_code и refresh_token')
  })

  app.post('/revoke', async (request, reply) => {
    const parsed = z.object({ token: z.string().min(1), client_id: z.string().min(1) }).safeParse(request.body)
    if (!parsed.success) return oauthError(reply, 400, 'invalid_request', 'Нужны token и client_id')
    const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, parsed.data.client_id)).limit(1)
    if (client) await revokeToken(db, parsed.data.token, client.id)
    // RFC 7009: the answer does not reveal whether the token existed.
    return reply.header('Cache-Control', 'no-store').send({})
  })
}

/**
 * Issues the code of an approved request; the browser goes to `redirectUrl`. In a transaction that holds the person
 * (lockActiveUser), like issueTokens.
 */
export async function issueCode(
  db: ModuleOptions['db'] | Tx,
  request: { clientId: string; redirectUri: string; codeChallenge: string; scope: string | null },
  userId: string,
  now: Date = new Date(),
): Promise<string> {
  const code = generateToken()
  await db.insert(oauthCodes).values({
    codeHash: hashToken(code),
    clientId: request.clientId,
    userId,
    redirectUri: request.redirectUri,
    codeChallenge: request.codeChallenge,
    scope: request.scope,
    expiresAt: new Date(now.getTime() + 5 * 60 * 1000),
  })
  return code
}

export { redirectWith }
