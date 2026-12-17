import { ConfirmPasswordRecoveryInput, InspectPasswordRecoveryInput, RequestPasswordRecoveryInput, type MeResponse } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { parseEncryptionKey } from '../../auth'
import { webTokenKey } from '../../auth/web-tokens'
import { setSessionCookie } from '../../http/session'
import { liveHub } from '../chats/hub'
import type { EmailTransport } from '../email/transport'
import { meDto } from '../rights/actor'
import type { ModuleOptions } from '../types'
import { PasswordRecoveryService } from './password-recovery'

export const passwordRecoveryRoutes: FastifyPluginAsync<ModuleOptions & { emailTransport: EmailTransport | null }> = async (app, { db, config, emailTransport }) => {
  const key = config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null
  const service = new PasswordRecoveryService(db, emailTransport, config.PUBLIC_URL, key, key ? webTokenKey(key) : null)
  // Mark cancellation before waiting for a running SMTP job. Production transport has explicit network timeouts.
  app.addHook('preClose', async () => { await service.queue.close() })
  app.addHook('onSend', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.post('/auth/password-recovery/request', async (request, reply) => {
    const input = RequestPasswordRecoveryInput.parse(request.body)
    const result = await service.request(input.email, request.ip || null)
    return reply.code(202).send(result)
  })
  app.post('/auth/password-recovery/inspect', async (request) => {
    const input = InspectPasswordRecoveryInput.parse(request.body)
    return service.inspect(input.token)
  })
  app.post('/auth/password-recovery/confirm', async (request, reply): Promise<MeResponse> => {
    const input = ConfirmPasswordRecoveryInput.parse(request.body)
    const userAgent = request.headers['user-agent']
    const result = await service.confirm(input, { userAgent: typeof userAgent === 'string' ? userAgent : null, ip: request.ip || null }, config.HELP_TOURS)
    liveHub.closeSessions(result.removedSessionIds)
    const me = await meDto(db, result.user)
    setSessionCookie(reply, result.sessionToken, config.NODE_ENV === 'production')
    return { me }
  })
}
