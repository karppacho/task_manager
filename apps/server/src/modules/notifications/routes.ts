import { NotificationPrefInput, ReadNotificationsInput, type UnreadNotificationsDto } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { NotificationService } from './service'

const PageQuery = z.object({
  before: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
})

/** The bell: feed, unread count, read marks, push settings. Contract: packages/shared/src/model/api.ts. */
export const notificationRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  const service = new NotificationService(db)

  app.get('/notifications', async (request) => service.page(requireActor(request), PageQuery.parse(request.query)))

  app.get('/notifications/unread', async (request): Promise<UnreadNotificationsDto> => ({
    count: await service.unread(requireActor(request)),
  }))

  app.post('/notifications/read', async (request, reply) => {
    const input = ReadNotificationsInput.parse(request.body ?? {})
    await service.markRead(requireActor(request), input)
    return reply.code(204).send()
  })

  app.get('/notifications/prefs', async (request) => service.prefs(requireActor(request)))

  app.put('/notifications/prefs', async (request) => service.setPref(requireActor(request), NotificationPrefInput.parse(request.body)))
}
