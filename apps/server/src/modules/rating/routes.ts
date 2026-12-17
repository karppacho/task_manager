import { AnalyticsQuery, PollVoteInput, type ColleaguePollResponse, type RatingDto, type RatingRangeDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { castVote, currentPoll } from './poll'
import { loadRatingForQuery } from './service'

/** GET /rating (rules in packages/shared/src/model/rating.ts) and the colleague poll. Visible to everyone signed in. */
export const ratingRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.get('/rating', async (request): Promise<RatingDto | RatingRangeDto> => {
    const actor = requireActor(request)
    const query = AnalyticsQuery.parse(request.query)
    return loadRatingForQuery(db, query, new Date(), actor.id)
  })

  /** This week's poll; `voted` only says whether the viewer has voted. */
  app.get('/rating/poll', async (request): Promise<ColleaguePollResponse> => currentPoll(db, requireActor(request).id, new Date()))

  /** One anonymous vote: the pair voter–candidate is stored nowhere and never logged. */
  app.post('/rating/poll/vote', async (request): Promise<ColleaguePollResponse> => {
    const actor = requireActor(request)
    const input = PollVoteInput.parse(request.body)
    return castVote(db, actor.id, input.candidateId, new Date())
  })
}
