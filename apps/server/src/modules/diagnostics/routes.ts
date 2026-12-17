import { DiagnosticsInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { DiagnosticsLimit } from './limit'

/** A note is a handful of ids and flags; anything bigger is not one. */
const BODY_LIMIT = 2048

/**
 * POST /diagnostics: a phone tells how a tapped push went (the service worker: window found, focus, message or new window;
 * the page: where the link came from, whether its task was in the data and opened). There is no inspector for an iPhone
 * without a Mac, so the line goes to the server log (apps/server/logs/server-YYYY-MM-DD.log in production). Ids and flags only.
 */
export const diagnosticsRoutes: FastifyPluginAsync<ModuleOptions> = async (app) => {
  const limit = new DiagnosticsLimit()
  app.post(
    '/diagnostics',
    {
      bodyLimit: BODY_LIMIT,
      // Before the body is read: without a session the answer is 401 whatever was sent.
      onRequest: async (request, reply) => {
        const actor = requireActor(request)
        if (!limit.take(actor.id)) return reply.header('Retry-After', '30').code(429).send({ error: 'rate_limited' })
      },
    },
    async (request, reply) => {
      const actor = requireActor(request)
      const { source, event, details } = DiagnosticsInput.parse(request.body)
      request.log.info({ userId: actor.id, source, event, details }, 'diagnostics')
      return reply.code(204).send()
    },
  )
}
