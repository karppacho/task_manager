import { OAuthDecisionInput, type AiConnectionDto, type OAuthDecisionResponse, type OAuthRequestDto } from '@task-manager/shared/model'
import { and, eq, gt, isNull } from 'drizzle-orm'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { oauthClients, oauthRequests, oauthTokens } from '../db/schema'
import { apiError } from '../http/errors'
import { requireActor } from '../http/session'
import { lockActiveUser } from '../modules/auth/service'
import type { ModuleOptions } from '../modules/types'
import { issueCode, redirectWith } from './oauth-routes'
import { revokeConnection } from './oauth-store'

const IdParams = z.object({ id: z.string() })
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

const EXPIRED = 'Запрос устарел или уже обработан. Начните подключение в нейросети заново.'

/** The profile list of connected assistants and the consent screen's two calls (all under /api, session required). */
export const aiApiRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.get('/ai-connections', async (request): Promise<AiConnectionDto[]> => {
    const actor = requireActor(request)
    const now = new Date()
    const rows = await db
      .select({
        clientRowId: oauthClients.id,
        name: oauthClients.name,
        authorizedAt: oauthTokens.authorizedAt,
        lastUsedAt: oauthTokens.lastUsedAt,
      })
      .from(oauthTokens)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthTokens.clientId))
      .where(and(eq(oauthTokens.userId, actor.id), isNull(oauthTokens.revokedAt), gt(oauthTokens.expiresAt, now)))
    const byClient = new Map<string, AiConnectionDto>()
    for (const row of rows) {
      const created = row.authorizedAt.toISOString()
      const used = row.lastUsedAt?.toISOString() ?? null
      const known = byClient.get(row.clientRowId)
      if (!known) byClient.set(row.clientRowId, { id: row.clientRowId, clientName: row.name, createdAt: created, lastUsedAt: used })
      else {
        if (created < known.createdAt) known.createdAt = created
        if (used && (!known.lastUsedAt || used > known.lastUsedAt)) known.lastUsedAt = used
      }
    }
    return [...byClient.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  })

  app.delete('/ai-connections/:id', async (request, reply) => {
    const actor = requireActor(request)
    const { id } = IdParams.parse(request.params)
    if (!isUuid(id)) throw apiError(404, 'not_found')
    const revoked = await revokeConnection(db, actor.id, id)
    if (revoked === 0) throw apiError(404, 'not_found')
    return reply.code(204).send()
  })

  async function pending(id: string) {
    if (!isUuid(id)) throw apiError(410, 'not_found', { message: EXPIRED })
    const [row] = await db
      .select({ request: oauthRequests, clientName: oauthClients.name })
      .from(oauthRequests)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthRequests.clientId))
      .where(eq(oauthRequests.id, id))
      .limit(1)
    if (!row || row.request.decidedAt !== null || row.request.expiresAt.getTime() <= Date.now()) {
      throw apiError(410, 'not_found', { message: EXPIRED })
    }
    return row
  }

  app.get('/oauth/requests/:id', async (request): Promise<OAuthRequestDto> => {
    requireActor(request)
    const { request: row, clientName } = await pending(IdParams.parse(request.params).id)
    return { id: row.id, clientName, redirectHost: new URL(row.redirectUri).host }
  })

  app.post('/oauth/requests/:id/decision', async (request): Promise<OAuthDecisionResponse> => {
    const actor = requireActor(request)
    const input = OAuthDecisionInput.parse(request.body)
    const { request: row } = await pending(IdParams.parse(request.params).id)
    // The decision and the code in one transaction, the person's row locked first (lockActiveUser): a block that lands between
    // the session check and the code leaves no code behind — the person is told they are no longer signed in.
    return db.transaction(async (tx): Promise<OAuthDecisionResponse> => {
      if (input.approve && !(await lockActiveUser(tx, actor.id))) throw apiError(401, 'unauthorized')
      // Whoever flips decided_at first owns the decision; a second click or tab gets «устарел».
      const [claimed] = await tx
        .update(oauthRequests)
        .set({ decidedAt: new Date() })
        .where(and(eq(oauthRequests.id, row.id), isNull(oauthRequests.decidedAt)))
        .returning({ id: oauthRequests.id })
      if (!claimed) throw apiError(410, 'not_found', { message: EXPIRED })
      if (!input.approve) {
        return {
          redirectUrl: redirectWith(row.redirectUri, { error: 'access_denied', error_description: 'Пользователь отказал', state: row.state ?? undefined }),
        }
      }
      const code = await issueCode(tx, row, actor.id)
      return { redirectUrl: redirectWith(row.redirectUri, { code, state: row.state ?? undefined }) }
    })
  })
}
