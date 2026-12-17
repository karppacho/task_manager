/**
 * Productivity rating, agreed with the PM on 26.10.2026. One source for the calculation and
 * for the rules shown in «Помощь» (the question «Как считается рейтинг?»): change a number here and both follow.
 *
 * Everyone starts at 0; a manager's credit is separate from their own completions.
 * Difficulty and priority do not count. Everyone is rated, the owner included.
 */
export const RATING_POINTS = {
  /** Fixed completion award when the responsible person is the task's author. */
  doneSelfAssigned: 2,
  managerOnTime: 1,
  doneOnTime: 10,
  /** On top of doneOnTime when finished at least RATING_EARLY_WORKDAYS working days early. */
  doneEarlyBonus: 2,
  doneLate: 3,
  /** Once, when an open task becomes overdue… */
  overdue: -5,
  /** …then for every further working day it stays open… */
  overduePerWorkday: -1,
  /** …but an overdue task never costs more than this in total. */
  overdueCap: -15,
  /** Sent back for rework (done → in progress). */
  reopened: -5,
  /** An approved due date move… */
  dueMoved: -2,
  /** …asked at least RATING_FREE_DUE_MOVE_WORKDAYS working days before the deadline. */
  dueMovedEarly: 0,
  /** Taken into work more than RATING_ACCEPT_WORKDAYS working days after first seeing the task. */
  lateAccept: -1,
  /** An honest refusal is better than a missed deadline. */
  declined: 0,
  cancelledByAuthor: 0,
} as const

export const RATING_EARLY_WORKDAYS = 1
export const RATING_FREE_DUE_MOVE_WORKDAYS = 3
export const RATING_ACCEPT_WORKDAYS = 1

export interface RatingRule {
  event: string
  /** «+10», «−5 сразу, затем −1 …», … */
  points: string
}

const signed = (n: number) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0')

/** The table on the rating page, in the order people meet these events. */
export const RATING_RULES: readonly RatingRule[] = [
  {
    event: 'Задача, которую поставил себе',
    points: `${signed(RATING_POINTS.doneSelfAssigned)} при завершении. Без бонуса за досрочную сдачу и штрафа за просрочку.`,
  },
  { event: 'Завершил задачу в срок', points: signed(RATING_POINTS.doneOnTime) },
  {
    event: `Завершил раньше срока хотя бы на ${RATING_EARLY_WORKDAYS} рабочий день`,
    points: `ещё ${signed(RATING_POINTS.doneEarlyBonus)}`,
  },
  { event: 'Завершил с просрочкой', points: signed(RATING_POINTS.doneLate) },
  {
    event: 'Задача просрочена и не завершена',
    points: `${signed(RATING_POINTS.overdue)} сразу, затем ${signed(RATING_POINTS.overduePerWorkday)} за каждый рабочий день, всего не больше ${signed(RATING_POINTS.overdueCap)}`,
  },
  { event: 'Задачу вернули на доработку', points: signed(RATING_POINTS.reopened) },
  {
    event: 'Согласованный перенос срока',
    points: `${signed(RATING_POINTS.dueMoved)}; ${signed(RATING_POINTS.dueMovedEarly)}, если попросил за ${RATING_FREE_DUE_MOVE_WORKDAYS}+ рабочих дня до срока`,
  },
  {
    event: `Взял в работу позже чем через ${RATING_ACCEPT_WORKDAYS} рабочий день после того, как увидел задачу`,
    points: signed(RATING_POINTS.lateAccept),
  },
  { event: 'Отказался от задачи с комментарием', points: signed(RATING_POINTS.declined) },
  { event: 'Задачу отменил постановщик', points: signed(RATING_POINTS.cancelledByAuthor) },
]

/** Plain-language rules shown above the table. */
export const RATING_PRINCIPLES: readonly string[] = [
  'У каждого рейтинг начинается с 0 — без задач нельзя выглядеть лучшим.',
  `За задачу или подзадачу баллы получает ответственный. Если он вовремя выполнил своё дело или поручение непосредственного руководителя, руководитель получает ${signed(RATING_POINTS.managerOnTime)} за задачу. Если нужна проверка, балл учитывается после принятия результата по дате сдачи.`,
  'Сложность и приоритет задачи не учитываются: важно, как и как быстро она выполнена.',
  'В рейтинге участвуют все сотрудники, включая собственника.',
]
