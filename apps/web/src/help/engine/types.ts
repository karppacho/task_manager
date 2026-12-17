// What a tour is made of. Types only from the app: the engine never touches the API (no tour step changes anything).
import type { HelpCaps, UserDto } from '@task-manager/shared/model'
import type { Section } from '../../components/Sidebar'
import type { TasksView } from '../../components/tasksView'

/**
 * `explain`: a tap inside the highlight is blocked, only «Далее» goes on.
 * `go`: the highlight is open for a tap; the person taps the element themself, «Далее» taps it for them. Only on navigation — a
 * menu item, a view, a tab, a window a tap opens without changing anything (anchors named `nav.*`, help/anchors.test.ts).
 */
export type StepKind = 'explain' | 'go'

/**
 * What «Далее» of a step makes the screen do before the next step, in the same tap (on an iPhone a window opened without a tap has a
 * history entry the swipe skips: WebKit 248303). The screen does it (TourProviderProps.onAction): the engine opens nothing itself.
 * - `open-sample-task`, `close-sample-task`: the made-up task of the overview (help/sample), which lives only while the tour does;
 * - `close-task-form`: the form of a new task, unsent (its draft stays);
 * - `close-menu`: the phone menu, at the end of the overview's chapter «Меню».
 */
export type TourAction = 'open-sample-task' | 'close-sample-task' | 'close-task-form' | 'close-menu'

export interface TourStep {
  id: string
  /**
   * `data-help` name(s) of the element to point at. With several, the first one that is visible in the current
   * layout wins (the desktop menu item or the phone header button). Without one the step is plain text.
   */
  anchor?: string | readonly string[]
  kind: StepKind
  title: string
  body: string
  /** A screenshot inside the scrollable instruction; intrinsic size prevents layout jumps while it loads. */
  image?: { src: string; alt: string; width: number; height: number }
  /** Which side of the screen the card prefers; `auto` lets the geometry decide. */
  placement?: 'auto' | 'top' | 'bottom'
  /** `go` only: the section its element opens (a menu item). The tour goes on there; any other section ends it. */
  to?: Section
  /**
   * Dropped when the tour starts if its anchor is not on the screen: a button this task, this person or this layout has not.
   * Only for steps on the screen the tour starts on — one behind a «переход» cannot be looked for yet.
   */
  ifPresent?: boolean
  /** `explain` only: done on «Далее» (TourAction). «Назад» does not step back over it: what it opened or closed stays so. */
  action?: TourAction
  /** The chapter of a long tour (the first-entry overview): the card counts the steps of the chapter, «‹глава› · n из m». */
  chapter?: string
}

/** What the app shows when a tour starts: the steps, and whether «Показать» is offered at all, depend on it. */
export interface TourContext {
  section: Section
  /** The task card open on top, if any. */
  openTaskId: string | null
  /** The phone layout (PHONE_QUERY): the menu is a drawer behind «≡», «Помощь» is the «?» of the top bar. */
  phone: boolean
  /** The view of «Задачи» whichever section is on screen, and whether this person has «Отделы». */
  tasksView: TasksView
  placesVisible: boolean
  caps: HelpCaps
  /** «Пульс» and «Администрирование» are in this person's menu. */
  showPulse: boolean
  showAdmin: boolean
  /** The server has the Telegram bot. */
  telegram: boolean
  /** The person on screen (in the demo, the one chosen in «Смотреть как»). */
  me: UserDto
}

export interface TourDefinition {
  /** The id of its question in «Помощь» (packages/shared/src/model/help.ts), or `basics` and `test`. */
  id: string
  /** Whether it can run here: true; false — no «Показать»; a line — shown in place of «Показать». Absent: always. */
  available?(ctx: TourContext): boolean | string
  /** `from`: an interrupted tour goes on from this step (only the overview keeps one: it goes on from the start of its chapter). */
  steps(ctx: TourContext, from?: string): TourStep[]
  /** The only step when none of the steps is on the screen (all `ifPresent`, none there): why there is nothing to point at. */
  fallback?: { title: string; body: string }
}

export function anchorNames(step: TourStep): readonly string[] {
  if (!step.anchor) return []
  return typeof step.anchor === 'string' ? [step.anchor] : step.anchor
}
