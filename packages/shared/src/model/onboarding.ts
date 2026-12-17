// The first-entry overview (wave D, the onboarding guide–6, §17): where a person is with it and how one action of
// theirs moves it. Pure: the server applies it to the stored row, the web reads the answer. Only the overview keeps progress
// (decision 28.10); the tours of single questions in «Помощь» keep none.

/**
 * The steps of the overview by id (apps/web/src/help/tours/basics.ts): the server stores no other. Since 03.11 the overview goes in
 * chapters and goes on from the start of the chapter of the saved step; the ids of the 7-step overview of 02.11 stay (a stand may
 * have them saved) and belong to the chapters «Задачи», «Уведомления» and «Меню».
 */
export const BASICS_STEP_IDS = [
  // «Задачи». A phone opens the menu on the way to «Задачи» when the overview starts elsewhere.
  'menu',
  'to-tasks',
  'tasks-overview',
  // From «Отделы» to «Канбан», for those whose «Задачи» open on «Отделы».
  'to-board',
  'my-tasks',
  'search',
  'filters',
  // «Новая задача»: the form opens, its fields are shown, it closes unsent. The way to «Задачи» only when the chapter is the first.
  'create-menu',
  'create-to-tasks',
  'create-open',
  'create-title',
  'create-description',
  'create-assignees',
  'create-priority',
  'create-due',
  'create-submit',
  'create-close',
  // «Учебная задача»: a made-up task that lives only in the overview (apps/web/src/help/sample).
  'sample-open',
  'sample-head',
  'sample-decline',
  'sample-accept',
  'sample-status',
  'sample-checklist',
  'sample-files',
  'sample-chat',
  'sample-history',
  'sample-close',
  // «Сотрудники».
  'people-menu',
  'to-people',
  'people-search',
  'people-to-structure',
  'people-tree',
  // «Уведомления»: the bell, then «Настройки»; on a phone also the card of this device.
  'notification-center',
  'settings-menu',
  'to-settings',
  'settings-device',
  'settings-prefs',
  'settings-digest',
  // «Меню»: the menu, «Выйти», «Помощь»; a phone opens the menu first.
  'menu-open',
  'navigation',
  'logout',
  'help',
  // «Установка на телефон»: the last chapter in an Android/iPhone browser. Older step ids stay valid for resume.
  'install-menu',
  'install-menu-link',
  'install-to-settings',
  'install-device',
  'install-home-screen',
] as const
export type BasicsStepId = (typeof BASICS_STEP_IDS)[number]

export const ONBOARDING_STATUSES = ['offered', 'deferred', 'in_progress', 'paused', 'completed', 'skipped'] as const
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number]

/**
 * What the person did: started the overview (or went on with it), reached a step, left it midway, chose «Позже» or «Пропустить
 * знакомство» in the welcome, went through it to the end.
 */
export const ONBOARDING_ACTIONS = ['start', 'step', 'pause', 'defer', 'skip', 'complete'] as const
export type OnboardingAction = (typeof ONBOARDING_ACTIONS)[number]

/** «Позже»: the welcome comes again at a later entry, but not sooner than a day after (ТЗ §5). */
export const DEFER_MS = 24 * 60 * 60 * 1000

export interface OnboardingState {
  status: OnboardingStatus
  /** Where an interrupted overview goes on from. */
  stepId: BasicsStepId | null
  /** «Позже»: the welcome waits until then. */
  offerAfter: Date | null
}

/**
 * The «переходы» on the way to «Задачи»: the menu, «Задачи», «Канбан». An overview that goes on after a pause shows them again before
 * the step it was left at, so reaching one of them is no progress over a step of the overview proper. The ways of the later chapters
 * are not here: such a step belongs to the chapter it leads into, and leaving on it goes on with that chapter.
 */
const WAY_STEP_IDS: readonly BasicsStepId[] = ['menu', 'to-tasks', 'to-board']

/** The step to keep: a «переход» does not take the place of a step of the overview proper saved before it. */
function progressStep(next: BasicsStepId | null, saved: BasicsStepId | null): BasicsStepId | null {
  return next !== null && WAY_STEP_IDS.includes(next) && saved !== null && !WAY_STEP_IDS.includes(saved) ? saved : next
}

/**
 * One action on the person's overview: the new state, or null when it changes nothing (and the server writes nothing). `state` is
 * null when the person has no row: they worked before the overview was switched on and are never offered it by itself.
 * - start, step: on the way, at that step (a «переход» keeps the step saved before it). A finished overview stays finished: going
 *   through it again is not progress.
 * - pause: only on the way. A pause that comes late from another device does not undo the end.
 * - defer, skip: only while offered — they are the welcome's buttons.
 * - complete: from anything.
 */
export function applyOnboarding(
  state: OnboardingState | null,
  action: OnboardingAction,
  stepId: BasicsStepId | null,
  now: Date,
): OnboardingState | null {
  const status = state?.status ?? null
  const saved = state?.stepId ?? null
  switch (action) {
    case 'start':
    case 'step': {
      if (status === 'completed') return null
      const at = progressStep(stepId, saved)
      if (status === 'in_progress' && saved === at) return null
      return { status: 'in_progress', stepId: at, offerAfter: null }
    }
    case 'pause':
      return status === 'in_progress' ? { status: 'paused', stepId: progressStep(stepId, saved) ?? saved, offerAfter: null } : null
    case 'defer':
      return status === 'offered' || status === 'deferred'
        ? { status: 'deferred', stepId: null, offerAfter: new Date(now.getTime() + DEFER_MS) }
        : null
    case 'skip':
      return status === 'offered' || status === 'deferred' ? { status: 'skipped', stepId: null, offerAfter: null } : null
    case 'complete':
      return status === 'completed' ? null : { status: 'completed', stepId: null, offerAfter: null }
  }
}

/** The welcome is due at this entry: offered and never answered, or «Позже» has run out. */
export function isOfferDue(state: OnboardingState | null, now: Date): boolean {
  if (!state) return false
  if (state.status === 'offered') return true
  return state.status === 'deferred' && (state.offerAfter === null || state.offerAfter.getTime() <= now.getTime())
}

export function isBasicsStepId(value: string | null | undefined): value is BasicsStepId {
  return (BASICS_STEP_IDS as readonly string[]).includes(value ?? '')
}
