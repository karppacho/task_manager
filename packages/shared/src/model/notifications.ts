/**
 * What a person can be notified about. The in-app feed always gets every kind; each person picks per
 * kind whether a push comes right away, in the 18:00 digest or not at all (Telegram joins later).
 */
export const NOTIFICATION_KINDS = [
  'assigned',
  'started',
  'review',
  'declined',
  'changed',
  'due_request',
  'due_decision',
  'closed',
  'mention',
  'reminder',
  'personal_reminder',
  'overdue',
  'owner_alert',
  'owner_activity',
  'ping',
  'top_five',
  'chat_message',
  'colleague_poll',
  'hot_request',
  'hot_decision',
] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

export const PUSH_MODES = ['instant', 'digest', 'off'] as const
export type PushMode = (typeof PUSH_MODES)[number]

export const PUSH_MODE_LABELS: Record<PushMode, string> = {
  instant: 'Сразу',
  digest: 'Сводкой в 18:00',
  off: 'Не присылать',
}

export interface NotificationKindInfo {
  /** Row title in «Настройки уведомлений». */
  label: string
  hint: string
  defaultPush: PushMode
  /** The owner's oversight of directors; nobody else gets it. */
  ownerOnly: boolean
  /** Assignments and deadlines (new task, changes, due requests and answers, reminders, overdue): digest yes, off no. */
  required: boolean
  /** Always pushed at once, never folded, not in the settings: «Напомнить» from those waiting for the result. */
  forced?: true
}

/** Push modes a person may pick for a kind: «Не присылать» is not offered for the required ones. */
export function pushModesFor(kind: NotificationKind): readonly PushMode[] {
  const info = NOTIFICATION_KIND_INFO[kind]
  if (info.forced) return ['instant']
  return info.required ? PUSH_MODES.filter((mode) => mode !== 'off') : PUSH_MODES
}

export const NOTIFICATION_KIND_INFO: Record<NotificationKind, NotificationKindInfo> = {
  personal_reminder: {
    label: 'Личные напоминания',
    hint: 'Напоминание, которое вы поставили себе на выбранное время',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
    forced: true,
  },
  review: {
    label: 'Сдача и проверка результата',
    hint: 'Задачу сдали на проверку, результат приняли или вернули в работу',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  assigned: {
    label: 'Новая задача для меня',
    hint: 'Назначили ответственным или соисполнителем',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  started: {
    label: 'Принятие задачи в работу',
    hint: 'Исполнитель принял поставленную или наблюдаемую мной задачу',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  declined: {
    label: 'Отказ от моей задачи',
    hint: 'Исполнитель отказался и указал причину',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  changed: {
    label: 'Изменения в моей задаче',
    hint: 'Срок, ответственный, приоритет, «Горит»',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  due_request: {
    label: 'Просят перенести срок',
    hint: 'По задачам, которые я поставил',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  due_decision: {
    label: 'Ответ на мой запрос переноса',
    hint: 'Согласовали или отказали',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  closed: {
    label: 'Завершение и возврат',
    hint: 'Мою задачу завершили или отменили, вернули мне в работу',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  mention: {
    label: 'Упоминания в чатах',
    hint: '@логин в чате задачи или в общем чате',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  reminder: {
    label: 'Напоминания о сроке',
    hint: 'За 5 рабочих дней и за день, в 9:00',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  overdue: {
    label: 'Просрочка',
    hint: 'Срок моей задачи прошёл',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  owner_alert: {
    label: 'Важное у руководителей',
    hint: 'Горящие, просроченные, возвраты в работу',
    defaultPush: 'instant',
    ownerOnly: true,
    required: false,
  },
  owner_activity: {
    label: 'Работа руководителей',
    hint: 'Новые и завершённые задачи, переносы сроков',
    defaultPush: 'digest',
    ownerOnly: true,
    required: false,
  },
  ping: {
    label: 'Напоминание по задаче',
    hint: 'Постановщик просит обратить внимание на задачу',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
    forced: true,
  },
  top_five: {
    label: 'Пятёрка недели',
    hint: 'В пятницу в 16:00 — лучшие по рейтингу за неделю',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  chat_message: {
    label: 'Сообщения в группах и личке',
    hint: 'Несколько сообщений одного чата за 3 минуты — одним уведомлением',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  colleague_poll: {
    label: 'Опрос коллег',
    hint: 'В среду в 12:00 — кто самый продуктивный на этой неделе',
    defaultPush: 'instant',
    ownerOnly: false,
    required: false,
  },
  hot_request: {
    label: 'Просят «Горит» вместо моей задачи',
    hint: 'У исполнителя уже горит моя задача — уступить или оставить',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
  hot_decision: {
    label: 'Ответ на мой запрос «Горит»',
    hint: 'Уступили флаг или оставили свою задачу',
    defaultPush: 'instant',
    ownerOnly: false,
    required: true,
  },
}

/** Daily times in Moscow: due reminders and overdue of date-only tasks, then the digest. */
export const REMINDER_TIME = '09:00'
export const DIGEST_TIME = '18:00'
