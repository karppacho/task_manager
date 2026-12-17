import { AnalyticsQuery, type PulseDto, type PulsePersonDto, type PulseRangeDto, type PulsePersonRangeDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { apiError } from '../../http/errors'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { loadPersonPulseForQuery, loadPulseForQuery } from './service'
import { loadBriefWorkloads } from './workload'
import { loadEfficiency } from './efficiency-service'

/**
 * The pulse and workload: GET /pulse (the table of everyone whose pulse the viewer sees) and
 * GET /pulse/:userId (one person). Who sees whom — canSeePulse; a hidden person answers 404 like a missing one.
 */
export const pulseRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.get('/pulse/efficiency', async (request, reply) => {
    const actor = requireActor(request)
    reply.header('Cache-Control', 'private, no-store')
    return loadEfficiency(db, actor, new Date())
  })

  app.get('/pulse/brief-workloads', async (request, reply) => {
    requireActor(request)
    reply.header('Cache-Control', 'private, no-store')
    return loadBriefWorkloads(db, undefined, new Date())
  })
  app.get('/pulse', async (request): Promise<PulseDto | PulseRangeDto> => {
    const actor = requireActor(request)
    const query = AnalyticsQuery.parse(request.query)
    return loadPulseForQuery(db, actor, query, new Date())
  })

  app.get<{ Params: { userId: string } }>('/pulse/:userId', async (request): Promise<PulsePersonDto | PulsePersonRangeDto> => {
    const actor = requireActor(request)
    const query = AnalyticsQuery.parse(request.query)
    const result = await loadPersonPulseForQuery(db, actor, request.params.userId, query, new Date())
    if (!result) throw apiError(404, 'not_found')
    return result
  })
}
