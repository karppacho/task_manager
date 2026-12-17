import type { TourDefinition, TourStep } from '../engine/types'

// The trial tour (`?tour=test`): checks the engine on the four anchors of the wave B foundation. Nothing is tapped for
// the person and nothing is sent to the server.
const HELP_STEP: TourStep = {
  id: 'help',
  // The menu item on a desktop, the «?» of the phone header on a phone: the visible one is taken.
  anchor: ['nav.help', 'nav.help-button'],
  kind: 'explain',
  title: 'Помощь',
  body: 'Здесь собраны ответы на вопросы по разделам. Это пробный показ: нажатия по подсвеченному месту сейчас отключены.',
}

const TASK_STEPS: TourStep[] = [
  {
    id: 'task-head',
    anchor: 'task.head',
    kind: 'explain',
    title: 'Шапка задачи',
    body: 'Вверху открытой карточки — название задачи и кнопки.',
  },
  {
    id: 'task-help',
    anchor: 'task.help-button',
    kind: 'explain',
    title: 'Помощь по задаче',
    body: 'Кнопка «?» открывает «Помощь» поверх карточки, задача остаётся открытой.',
  },
]

export const testTour: TourDefinition = {
  id: 'test',
  // The tour does not open the task: it points inside the card only when the person has it open.
  steps: (ctx) => (ctx.openTaskId ? [HELP_STEP, ...TASK_STEPS] : [HELP_STEP]),
}
