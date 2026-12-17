import { moscowParts, ReminderInstant } from '@task-manager/shared/model'

export function reminderFields(at?: string): { date: string; time: string } {
  const parts = moscowParts(at ? new Date(at) : new Date(Date.now() + 86_400_000))
  return { date: parts.date, time: at ? parts.time.slice(0, 5) : '10:30' }
}
export function reminderInstant(date: string, time: string, now = Date.now()): { at?: string; error?: string } {
  if (!date) return { error: 'Укажите дату.' }
  if (!time) return { error: 'Укажите время.' }
  const at = `${date}T${time}:00+03:00`
  if (!ReminderInstant.safeParse(at).success) return { error: 'Укажите корректные дату и время.' }
  if (Date.parse(at) <= now) return { error: 'Выберите дату и время в будущем.' }
  return { at }
}
export const formatReminder = (at: string, now = new Date()): string => new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: 'numeric', month: 'long', year: moscowParts(new Date(at)).date.slice(0, 4) !== moscowParts(now).date.slice(0, 4) ? 'numeric' : undefined,
  hour: '2-digit', minute: '2-digit',
}).format(new Date(at)) + ' МСК'
