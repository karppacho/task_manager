import type { ChatKey, MessageDto } from '@task-manager/shared/model'
import { moscowToday, shiftIsoDate } from '../dates'
import { festivalTasks, type Dialogue } from './demoFestival'

const general: Dialogue = [
  ['owner', 'Доброе утро! До открытия «Света и бумаги» осталась неделя. Давайте сверим, что готово на площадках.'],
  ['anna', 'У входа в студию уже висят пробные афиши. Заголовок читается даже из дальнего конца двора.'],
  ['ilya', 'Собрали вопросы от гостей. Чаще всего спрашивают про лифт и переход в лекторий.'],
  ['nika', 'На новой карте обозначила оба маршрута. Принесу распечатку на обход.'],
  ['timur', 'В зале «Призма» идёт настройка света. Для репетиции завтра нужны два человека в первом ряду.'],
  ['dina', 'Я приду с волонтёрами. Заодно проверим, хорошо ли видно субтитры с крайних мест.'],
  ['alina', 'На маркете подтвердились все 24 участника. Две большие стойки перенесли в конец ряда.'],
  ['owner', 'Спасибо! Обход начнём у входа в «Маяк». Возьмите карту и по одному образцу печатных материалов.'],
]

interface DemoRoom { id: string; title: string; contact?: string; messages: Dialogue }
export const demoRooms: DemoRoom[] = [
  {
    id: '00000000-0000-4000-8000-000000000501', title: 'Открытие фестиваля',
    messages: [
      ['olga', 'Предлагаю начать с приветствия и сразу перейти к художникам.'],
      ['roman', 'В первом зале разместятся две группы. Разделим гостей по цвету бейджа.'],
      ['owner', 'Хорошо. Кто встретит вторую группу у гардероба?'],
      ['maria', 'Дина и ещё двое волонтёров. Уже добавила им смену.'],
      ['olga', 'Отлично, добавляю точку встречи в программу.'],
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000502', title: 'Афиша', contact: 'anna',
    messages: [
      ['anna', 'Какой вариант афиши берём для входной группы? На тёмном сильнее контраст, на светлом лучше видно бумагу.'],
      ['owner', 'Мне нравится светлый. Покажем, из чего сделана работа.'],
      ['anna', 'Тогда сделаю заголовок крупнее. Вечером принесу цветопробу в студию.'],
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000503', title: 'Монтаж и площадки',
    messages: [
      ['roman', 'Завтра привозят стенды для маркета. Нужен свободный проезд у павильона.'],
      ['lina', 'Согласовала два окна разгрузки, в 9 и в 11 утра.'],
      ['timur', 'Кабели у входа уберём до первой машины.'],
      ['owner', 'Сначала расставим широкие стойки, потом займёмся книжными столами.'],
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000504', title: 'Регистрация', contact: 'ilya',
    messages: [
      ['ilya', 'На утреннюю экскурсию уже две школьные группы. Оставить ещё один сеанс?'],
      ['owner', 'Да, если найдём сопровождающего. Уточни у Марии.'],
      ['ilya', 'Мария подтвердила. Открываю дополнительный сеанс на 11 утра.'],
    ],
  },
]

// Messages predate the visit, even if the demo is opened right after midnight.
export function demoMessages(chatKey: ChatKey, today = moscowToday()): MessageDto[] {
  const task = festivalTasks.find(item => item.id === chatKey)
  const room = demoRooms.find(item => item.id === chatKey)
  const lines = chatKey === 'general' ? general : room?.messages ?? task?.discussion ?? []
  const day = shiftIsoDate(today, task?.finished ?? -1)
  return lines.map(([authorId, body], i) => ({
    id: `${chatKey}-message-${i}`, chatKey, taskId: task?.id ?? null, chatId: room?.id ?? null, authorId, body,
    createdAt: `${day}T11:${String(5 + i * 6).padStart(2, '0')}:00.000+03:00`,
    kind: null, payload: null, editedAt: null, deleted: false, via: null, mentions: [], attachments: [],
  }))
}
