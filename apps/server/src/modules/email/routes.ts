import { ConfirmRecoveryEmailInput, RemoveRecoveryEmailInput, RequestRecoveryEmailInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { parseEncryptionKey } from '../../auth'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { RecoveryEmailService } from './service'
import type { EmailTransport } from './transport'

export const emailRoutes: FastifyPluginAsync<ModuleOptions & { emailTransport: EmailTransport | null }> = async (app, options) => {
  const { db, config, emailTransport } = options
  const service = new RecoveryEmailService(db, emailTransport, config.PUBLIC_URL, config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null)
  app.addHook('onSend', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.get('/auth/recovery-email', async (request) => service.status({ actor: requireActor(request), ip: request.ip || null }))
  app.post('/auth/recovery-email/request', async (request) => {
    const actor = requireActor(request)
    return service.request({ actor, ip: request.ip || null }, RequestRecoveryEmailInput.parse(request.body))
  })
  app.post('/auth/recovery-email/confirm', async (request, reply) => {
    const actor = requireActor(request)
    const input = ConfirmRecoveryEmailInput.parse(request.body)
    await service.confirm({ actor, ip: request.ip || null }, input.token)
    return reply.code(204).send()
  })
  app.post('/auth/recovery-email/remove', async (request, reply) => {
    const actor = requireActor(request)
    await service.remove({ actor, ip: request.ip || null }, RemoveRecoveryEmailInput.parse(request.body))
    return reply.code(204).send()
  })
}
