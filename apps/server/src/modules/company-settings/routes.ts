import { UpdateCompanySettingsInput } from '@task-manager/shared/model'
import type { FastifyPluginAsync } from 'fastify'
import { requireActor } from '../../http/session'
import { liveHub } from '../chats/hub'
import type { ModuleOptions } from '../types'
import { readCompanySettings, updateCompanySettings } from './service'

export const companySettingsRoutes: FastifyPluginAsync<ModuleOptions> = async (app, { db }) => {
  app.addHook('onSend', async (_request, reply) => { reply.header('Cache-Control', 'no-store') })
  app.get('/company-settings', request => readCompanySettings(db, requireActor(request)))
  app.patch('/company-settings', async request => {
    const result = await updateCompanySettings(db, requireActor(request), UpdateCompanySettingsInput.parse(request.body))
    liveHub.broadcast({ type: 'directory.changed' })
    return result
  })
}
