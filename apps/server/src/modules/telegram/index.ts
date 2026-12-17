import type { TelegramLinkDto, TelegramStatusDto } from '@task-manager/shared/model'
import { eq } from 'drizzle-orm'
import type { FastifyPluginAsync } from 'fastify'
import { telegramBot } from '../../config'
import { telegramLinks } from '../../db/schema'
import { apiError } from '../../http/errors'
import { requireActor } from '../../http/session'
import type { ModuleOptions } from '../types'
import { TelegramApiError } from './client'
import { createLinkCode } from './link'
import { TelegramPoller } from './poller'

/**
 * Telegram: the /telegram routes of the signed-in person, and (only in the process started with
 * TELEGRAM_POLLING=1) the reading of the bot's messages. Sending notices is the TelegramSender of the Notifier.
 * Everything stays off without the bot: no token or username, no routes (404) and no polling.
 */
export const telegramPlugin: FastifyPluginAsync<ModuleOptions> = async (app, { db, config, notifier }) => {
  const bot = telegramBot(config)
  const api = notifier.telegram.client
  if (!bot || !api) return
  const poller = config.TELEGRAM_POLLING ? new TelegramPoller(db, api, app.log) : null

  app.get('/telegram', async (request): Promise<TelegramStatusDto> => {
    const actor = requireActor(request)
    const [link] = await db.select({ linkedAt: telegramLinks.linkedAt }).from(telegramLinks).where(eq(telegramLinks.userId, actor.id))
    return { linked: Boolean(link), linkedAt: link?.linkedAt.toISOString() ?? null, bot: poller?.status() ?? null }
  })

  app.post('/telegram/link', async (request): Promise<TelegramLinkDto> => {
    const { code, expiresAt } = await createLinkCode(db, requireActor(request).id)
    return { url: `https://t.me/${encodeURIComponent(bot.username)}?start=${code}`, expiresAt: expiresAt.toISOString() }
  })

  app.delete('/telegram', async (request, reply) => {
    await db.delete(telegramLinks).where(eq(telegramLinks.userId, requireActor(request).id))
    return reply.code(204).send()
  })

  app.post('/telegram/test', async (request, reply) => {
    const actor = requireActor(request)
    try {
      if (!(await notifier.telegram.sendTest(actor.id))) throw apiError(409, 'conflict', { message: 'Telegram не подключён' })
    } catch (error) {
      if (!(error instanceof TelegramApiError)) throw error
      request.log.warn({ code: error.code, reason: error.message }, 'telegram test failed')
      // Codes the web shows the server's text for (not `internal`, which it words itself).
      if (error.blocked) throw apiError(409, 'conflict', { message: 'Бот заблокирован в этом чате, подключение снято. Подключите Telegram заново.' })
      throw apiError(502, 'unavailable', { message: 'Telegram сейчас не отвечает — тестовое не отправлено. Попробуйте позже.' })
    }
    return reply.code(204).send()
  })

  if (poller) {
    app.addHook('onReady', async () => poller.start())
    app.addHook('onClose', async () => poller.stop())
  }
  app.addHook('onClose', async () => notifier.telegram.stop())
}
