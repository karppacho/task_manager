import type { TelegramLinkDto, TelegramStatusDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { request } from '../api/http'

/** The /telegram routes; the demo build has no server and keeps a made-up chat in this tab. */
export interface TelegramClient {
  status(): Promise<TelegramStatusDto>
  link(): Promise<TelegramLinkDto>
  test(): Promise<void>
  unlink(): Promise<void>
}

const serverClient: TelegramClient = {
  status: () => request<TelegramStatusDto>('GET', '/telegram'),
  link: () => request<TelegramLinkDto>('POST', '/telegram/link'),
  test: () => request<void>('POST', '/telegram/test'),
  unlink: () => request<void>('DELETE', '/telegram'),
}

let demoLinkedAt: string | null = null
const demoClient: TelegramClient = {
  status: async () => ({ linked: demoLinkedAt !== null, linkedAt: demoLinkedAt, bot: null }),
  link: async () => {
    // The made-up bot answers at once.
    demoLinkedAt = new Date().toISOString()
    return { url: '#telegram-demo', expiresAt: new Date(Date.now() + 600_000).toISOString() }
  },
  test: async () => undefined,
  unlink: async () => {
    demoLinkedAt = null
  },
}

export const telegramApi: TelegramClient = DEMO ? demoClient : serverClient
