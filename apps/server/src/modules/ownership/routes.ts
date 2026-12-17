import { ConfirmOwnershipInput, PreviewOwnershipInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { parseEncryptionKey } from '../../auth'
import { requireActor } from '../../http/session'
import { liveHub } from '../chats/hub'
import type { ModuleOptions } from '../types'
import { OwnershipService } from './service'

export const ownershipRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db, config }) => {
  const service = new OwnershipService(db, config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null)
  app.addHook('onSend', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.post('/admin/ownership/preview', async (request) => service.preview({ actor: requireActor(request), ip: request.ip || null }, PreviewOwnershipInput.parse(request.body)))
  app.post('/admin/ownership/confirm', async (request, reply) => {
    await service.confirm({ actor: requireActor(request), ip: request.ip || null }, ConfirmOwnershipInput.parse(request.body))
    liveHub.broadcast({ type: 'directory.changed' })
    liveHub.broadcast({ type: 'tasks.resync' })
    return reply.code(204).send()
  })
}
