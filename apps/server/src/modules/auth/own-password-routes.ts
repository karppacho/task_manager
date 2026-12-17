import type { FastifyPluginAsync } from 'fastify'
import { parseEncryptionKey } from '../../auth'
import { requireActor } from '../../http/session'
import { liveHub } from '../chats/hub'
import type { ModuleOptions } from '../types'
import { OwnPasswordInput, OwnPasswordService } from './own-password'

export const ownPasswordRoutes: FastifyPluginAsync<Pick<ModuleOptions, 'db' | 'config'>> = async (app, { db, config }) => {
  let key: Buffer | null = null
  try { key = config.TOTP_ENCRYPTION_KEY ? parseEncryptionKey(config.TOTP_ENCRYPTION_KEY) : null } catch { /* Report unavailable without logging credentials. */ }
  const service = new OwnPasswordService(db, key)
  app.addHook('onSend', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.get('/auth/own-password', async request => service.status(requireActor(request)))
  app.post('/auth/own-password', async request => {
    const actor = requireActor(request)
    const result = await service.change(actor, OwnPasswordInput.parse(request.body), request.ip || null)
    // Exact old families only, after commit. No cookie writer: a late reply cannot erase a newer sign-in.
    liveHub.closeSessions(result.removedSessionIds)
    return { ok: true as const, reauthenticationRequired: true as const }
  })
}
