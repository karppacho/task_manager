import {
  NOTIFICATION_KIND_INFO,
  NOTIFICATION_KINDS,
  type NotificationDto,
  type NotificationPrefDto,
  type NotificationPrefInput,
  type NotificationsPage,
  type ReadNotificationsInput,
} from '@task-manager/shared/model'
import { DEMO } from '../api'
import { notificationApi } from '../api/server'

/** What the bell, the feed and the settings read: the server, or a few made-up items in the demo. */
export interface NotificationSource {
  page(before?: string | null): Promise<NotificationsPage>
  unread(): Promise<number>
  read(input?: ReadNotificationsInput): Promise<void>
  prefs(): Promise<NotificationPrefDto[]>
  setPref(input: NotificationPrefInput): Promise<NotificationPrefDto>
}

const serverSource: NotificationSource = {
  page: (before) => notificationApi.page(before),
  unread: async () => (await notificationApi.unread()).count,
  read: (input) => notificationApi.read(input),
  prefs: () => notificationApi.prefs(),
  setPref: (input) => notificationApi.setPref(input),
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()

// The demo has no server: two sample items that can be read in this tab only.
const demoItems: NotificationDto[] = [
  {
    id: 'demo-1',
    kind: 'assigned',
    taskId: 'T-130',
    chatId: null,
    title: 'Подготовка к открытию',
    body: '«Проверить готовность площадок к открытию» · срок сегодня',
    createdAt: hoursAgo(1),
    readAt: null,
  },
  {
    id: 'demo-2',
    kind: 'reminder',
    taskId: 'T-101',
    chatId: null,
    title: 'Напоминание об афише',
    body: '«Утвердить афишу фестиваля „Свет и бумага“»',
    createdAt: hoursAgo(26),
    readAt: null,
  },
]

const demoSource: NotificationSource = {
  page: async () => ({ items: demoItems.map((item) => ({ ...item })), nextBefore: null }),
  unread: async () => demoItems.filter((item) => item.readAt === null).length,
  read: async (input = {}) => {
    for (const item of demoItems) {
      const hit = input.ids
        ? input.ids.includes(item.id)
        : input.taskId
          ? item.taskId === input.taskId
          : input.chatId
            ? item.chatId === input.chatId
            : input.general
              ? item.taskId === null && item.chatId === null && (item.kind === 'mention' || item.kind === 'top_five' || item.kind === 'colleague_poll')
              : true
      if (hit) item.readAt ??= new Date().toISOString()
    }
  },
  prefs: async () =>
    NOTIFICATION_KINDS.filter((kind) => !NOTIFICATION_KIND_INFO[kind].forced).map((kind) => ({
      kind,
      push: NOTIFICATION_KIND_INFO[kind].defaultPush,
      telegram: 'off' as const,
    })),
  setPref: async () => {
    throw new Error('В тестовой версии настройки не сохраняются')
  },
}

export const notificationSource: NotificationSource = DEMO ? demoSource : serverSource
