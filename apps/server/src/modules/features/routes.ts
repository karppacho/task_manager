import type { FeaturesDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { telegramBot } from '../../config'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'

/** GET /features: what this server has switched on, so the web app shows only that (the tours, Telegram). */
export const featureRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { config }) => {
  const bot = telegramBot(config)
  const features: FeaturesDto = { helpTours: config.HELP_TOURS, telegram: bot ? { botUsername: bot.username } : null }

  app.get('/features', async (request): Promise<FeaturesDto> => {
    requireActor(request)
    return features
  })
}
