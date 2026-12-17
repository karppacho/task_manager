import type { BasicsStepId } from '@task-manager/shared/model'
import type { TourContext, TourDefinition, TourStep } from '../engine/types'
import { isAndroidDevice, isInstalledApp, isIosDevice, pushDevice } from './device'
import { installSteps, PUSH_STATE } from './other'
import { goToBoard, goToSection, OUTSIDE_TASK } from './steps'
import { CREATE_STEPS } from './tasks'

// The first-entry overview: «Задачи», «Новая задача» (the form, closed unsent), «Учебная задача» (a made-up card, help/sample,
// whose «Взять в работу» changes nothing but itself), «Сотрудники», «Уведомления», «Меню», then «Установка на телефон»
// (in an Android/iPhone browser). The hint counts the steps of the chapter. The step ids are BASICS_STEP_IDS of the shared model: the server
// keeps the step an interrupted overview was left on, and «Продолжить обзор» starts that step's chapter afresh, the way to it built
// from the screen the person is on now.

type BasicsStep = TourStep & { id: BasicsStepId }

interface Chapter {
  title: string
  /** Every id its steps may have, in any layout (the server keeps them; the overview goes on from the chapter of one). */
  ids: readonly BasicsStepId[]
  /** `screen`: where the screen stands when the chapter begins — the one the overview starts on, then where the chapters led. */
  steps(screen: TourContext): BasicsStep[]
  /** Where the screen stands after it. */
  after(screen: TourContext): TourContext
}

/** The demo build has no server: its form of a new task does not open (TasksPage), nor is anybody signed in to sign out. */
const demo = () => import.meta.env.VITE_DEMO === '1'

/** Steps of the shared helpers (steps.ts) under the ids of this overview: the way of a later chapter has ids of its own. */
function named(steps: readonly TourStep[], rename: Readonly<Record<string, BasicsStepId>> = {}): BasicsStep[] {
  return steps.map((step) => ({ ...step, id: rename[step.id] ?? (step.id as BasicsStepId) }))
}

function explain(id: BasicsStepId, anchor: string | readonly string[] | undefined, title: string, body: string): BasicsStep {
  return { id, ...(anchor ? { anchor } : {}), kind: 'explain', title, body }
}

// ---- «Задачи»: the view, «Мои задачи», the search, «Фильтры» ----

function tasksOverview(ctx: TourContext): BasicsStep {
  return explain(
    'tasks-overview',
    'tasks.views',
    'Все задачи — здесь',
    ctx.placesVisible
      ? 'Здесь три вида: «Отделы» — офисы и люди, «Канбан» — задачи по статусам, «Список» — таблица. Выбранный вид запоминается.'
      : 'На доске задачи собраны по статусам. Переключайтесь между канбаном и списком — как вам удобнее.',
  )
}

const tasksChapter: Chapter = {
  title: 'Задачи',
  ids: ['menu', 'to-tasks', 'tasks-overview', 'to-board', 'my-tasks', 'search', 'filters'],
  steps: (screen) => [
    ...named(goToSection('tasks', screen, { title: 'Начнём с задач', body: 'Нажмите «Задачи» — или «Далее», и мы откроем их сами.' })),
    tasksOverview(screen),
    ...named(goToBoard(screen)),
    explain('my-tasks', 'tasks.my', 'Начните со своих задач', 'Этот фильтр оставит задачи, где ответственный вы. Рядом — «Поставленные мной».'),
    explain('search', 'tasks.search', 'Найдите нужное', 'Ищите задачу по названию, описанию, имени ответственного или словам из обсуждения.'),
    explain('filters', 'nav.filters', 'Уточните список', 'Фильтры помогают выбрать задачи по ответственному, статусу, сроку и другим условиям.'),
  ],
  after: (screen) => ({ ...screen, section: 'tasks', tasksView: screen.tasksView === 'places' ? 'board' : screen.tasksView }),
}

// ---- «Новая задача»: the form opens, its fields one by one (the steps of «Как поставить задачу?», tasks.ts), it closes unsent ----

const CREATE_IDS: Readonly<Record<string, BasicsStepId>> = {
  menu: 'create-menu',
  'to-tasks': 'create-to-tasks',
  title: 'create-title',
  description: 'create-description',
  assignees: 'create-assignees',
  priority: 'create-priority',
  due: 'create-due',
  submit: 'create-submit',
}

const createChapter: Chapter = {
  title: 'Новая задача',
  ids: ['create-menu', 'create-to-tasks', 'create-open', 'create-title', 'create-description', 'create-assignees', 'create-priority', 'create-due', 'create-submit', 'create-close'],
  steps: (screen) =>
    demo()
      ? []
      : [
          ...named(goToSection('tasks', screen), CREATE_IDS),
          {
            id: 'create-open',
            anchor: 'nav.create-task',
            kind: 'go',
            title: 'Как поставить задачу',
            body: 'Нажмите «Создать задачу» — или «Далее», и откроется форма. Мы только покажем поля: ничего не создаётся и не отправляется.',
          },
          ...named(CREATE_STEPS, CREATE_IDS),
          {
            ...explain(
              'create-close',
              undefined,
              'Форма закроется',
              'Нажмите «Далее» — форма закроется, задача не создастся. Если вы что-то вписали, черновик останется до следующего раза.',
            ),
            action: 'close-task-form',
          },
        ],
  after: (screen) => ({ ...screen, section: 'tasks' }),
}

// ---- «Учебная задача»: the card of a made-up task (help/sample/SampleTask.tsx), opened and closed by the overview ----

const sampleChapter: Chapter = {
  title: 'Учебная задача',
  ids: ['sample-open', 'sample-head', 'sample-decline', 'sample-accept', 'sample-status', 'sample-checklist', 'sample-files', 'sample-chat', 'sample-history', 'sample-close'],
  steps: () => [
    {
      ...explain(
        'sample-open',
        undefined,
        'Работа с задачей',
        'Покажем карточку задачи на учебном примере: такой задачи нет, и ничего из сделанного в ней не сохранится. Нажмите «Далее» — она откроется.',
      ),
      action: 'open-sample-task',
    },
    explain(
      'sample-head',
      'sample.head',
      'Что от вас нужно',
      'Вверху — статус, приоритет и название задачи, под ними — ответственный, постановщик и срок. Кнопки в карточке зависят от вашей роли в задаче и её статуса.',
    ),
    explain('sample-decline', 'sample.decline', 'Задача не ваша?', 'Пока задача не принята, от неё можно отказаться: «Отказаться» и причина. Постановщик решит, что дальше.'),
    // The made-up button: the status changes on the card itself, nothing goes anywhere.
    {
      id: 'sample-accept',
      anchor: 'sample.accept',
      kind: 'go',
      title: 'Возьмите задачу в работу',
      body: 'Нажмите «Взять в работу» — или «Далее». Так ответственный принимает задачу: статус станет «В работе».',
    },
    explain(
      'sample-status',
      'sample.status',
      'Завершите, когда сделано',
      'Теперь задача «В работе». Когда всё готово — «Завершить»; не успеваете к сроку — «Попросить перенос срока». В учебной задаче эти кнопки не нажимаются.',
    ),
    explain(
      'sample-checklist',
      'sample.checklist',
      'Чек-лист',
      'Шаги работы: в настоящей задаче пункты отмечают флажками по ходу дела, а при завершении неотмеченные отметятся сами.',
    ),
    explain(
      'sample-files',
      'sample.files',
      'Файлы',
      'Результат — фото или документ — прикладывайте кнопкой «Прикрепить». Если отмечено «Нужен документ», без файла задачу не завершить.',
    ),
    explain('sample-chat', 'sample.chat', 'Обсуждение', 'Вопросы по задаче пишите здесь: переписка останется рядом с задачей, её видят все участники.'),
    explain('sample-history', 'sample.history', 'История', 'Здесь видно, кто и что делал в задаче, — вот и ваше «Взять в работу».'),
    {
      ...explain('sample-close', undefined, 'Учебная задача закроется', 'Нажмите «Далее» — она исчезнет. Настоящую задачу открывают нажатием на неё в «Задачах».'),
      action: 'close-sample-task',
    },
  ],
  after: (screen) => screen,
}

// ---- «Сотрудники»: the search, «Структура» ----

const peopleChapter: Chapter = {
  title: 'Сотрудники',
  ids: ['people-menu', 'to-people', 'people-search', 'people-to-structure', 'people-tree'],
  steps: (screen) => [
    ...named(goToSection('people', screen), { menu: 'people-menu' }),
    explain(
      'people-search',
      'people.search',
      'Найдите коллегу',
      'Введите имя, фамилию или роль — список сразу сузится. Нажатие на человека откроет его карточку: телефон, почта, график и руководитель.',
    ),
    // A tab opens without writing anything.
    { id: 'people-to-structure', anchor: 'nav.people-structure', kind: 'go', title: 'Откройте «Дерево подчинения»', body: 'Нажмите «Дерево подчинения» — или «Далее».' },
    explain('people-tree', 'people.tree-person', 'Кто кому подчиняется', 'Дерево идёт от собственника вниз, у каждого — роль. Строка «Имя или роль» ищет и здесь.'),
  ],
  after: (screen) => ({ ...screen, section: 'people' }),
}

// ---- «Установка на телефон»: the final chapter, with the user's screenshots ----

const needsPhoneInstall = () => (isAndroidDevice() || isIosDevice()) && !isInstalledApp()

const installChapter: Chapter = {
  title: 'Установка на телефон',
  ids: ['install-menu', 'install-menu-link', 'install-to-settings', 'install-device', 'install-home-screen'],
  steps: (screen) => {
    if (!needsPhoneInstall()) return []
    const way = named(goToSection('settings', screen), { menu: 'install-menu', 'to-settings': 'install-to-settings' })
    const inMenu =
      screen.phone && way.length === 2
        ? [
            explain(
              'install-menu-link',
              'menu.install',
              'Добавьте «Задачи» на рабочий стол',
              'Внизу меню есть «Установить приложение». На Android этот пункт откроет установку или инструкцию, на iPhone — шаги для Safari. Нажмите «Далее», чтобы узнать порядок действий.',
            ),
          ]
        : []
    return [
      ...way.slice(0, 1),
      ...inMenu,
      ...way.slice(1),
      ...named(installSteps(), { install: 'install-device' }),
    ]
  },
  after: (screen) => (needsPhoneInstall() ? { ...screen, section: 'settings' } : screen),
}

// ---- «Уведомления»: the bell, «Настройки» (on a phone, the card of this device first: it is above the list) ----

const noticesChapter: Chapter = {
  title: 'Уведомления',
  ids: ['notification-center', 'settings-menu', 'to-settings', 'settings-device', 'settings-prefs', 'settings-digest'],
  steps: (screen) => [
    explain(
      'notification-center',
      'nav.bell',
      'Следите за обновлениями',
      'Колокольчик собирает уведомления о ваших задачах и чатах. Что приходит на телефон, выбирают в «Настройках».',
    ),
    ...named(goToSection('settings', screen), { menu: 'settings-menu' }),
    ...(screen.phone ? [explain('settings-device', 'settings.push', 'Уведомления на этом устройстве', PUSH_STATE[pushDevice()])] : []),
    explain(
      'settings-prefs',
      'settings.prefs',
      'Что присылать пушем',
      'Для каждого вида уведомлений выберите, как он придёт на телефон: «Сразу» или «Сводкой в 18:00»; некоторые можно и не присылать.',
    ),
    explain(
      'settings-digest',
      'settings.row-optional',
      'Сводкой в 18:00',
      'Например, у «Упоминания в чатах» выберите «Сводкой в 18:00»: вместо отдельных пушей в 18:00 придёт одно — «Сводка за день».',
    ),
  ],
  after: (screen) => ({ ...screen, section: 'settings' }),
}

// ---- «Меню»: the menu, «Выйти», «Помощь». A phone opens the menu, and «Далее» of its last step closes it again: the overview ends
// on the «?» of the top bar, not over an open drawer. ----

const menuChapter: Chapter = {
  title: 'Меню',
  ids: ['menu-open', 'navigation', 'logout', 'help'],
  steps: (screen) => {
    const inMenu: BasicsStep[] = [
      explain('navigation', 'menu.main', 'Остальные разделы — в меню', 'Здесь сотрудники, роадмап, чаты и рейтинг. Состав меню зависит от вашего доступа.'),
      ...(demo()
        ? []
        : [
            explain(
              'logout',
              'menu.logout',
              'Выйти — внизу меню',
              '«Выйти» закроет вход на этом устройстве, «Выйти на всех устройствах» — везде, например если телефон потерялся.',
            ),
          ]),
    ]
    const help = (anchor: string | readonly string[]) =>
      explain(
        'help',
        anchor,
        'Инструкции всегда под рукой',
        'Здесь можно повторить обзор и найти ответ на вопрос. У многих ответов есть кнопка «Показать».',
      )
    if (!screen.phone) return [...inMenu, help(['nav.help', 'nav.help-button'])]
    const last = inMenu.length - 1
    return [
      { id: 'menu-open', anchor: 'nav.menu', kind: 'go', title: 'Откройте меню', body: 'Нажмите ≡ — или «Далее». Меню открывается и движением от левого края экрана.' },
      ...inMenu.map((step, i): BasicsStep => (i === last ? { ...step, action: 'close-menu' } : step)),
      // Only the «?» of the top bar: the menu item is still sliding away when this step looks for its anchor.
      help('nav.help-button'),
    ]
  },
  after: (screen) => screen,
}

const CHAPTERS: readonly Chapter[] = [tasksChapter, createChapter, sampleChapter, peopleChapter, noticesChapter, menuChapter, installChapter]

/** The chapter a step of the overview belongs to; -1 for an unknown one (the overview then starts from the beginning). */
function chapterIndex(stepId: string | null | undefined): number {
  return CHAPTERS.findIndex((chapter) => (chapter.ids as readonly string[]).includes(stepId ?? ''))
}

/** The name of the chapter «Продолжить обзор» starts from (help/onboarding/OverviewCard.tsx). */
export function chapterTitle(stepId: string | null | undefined): string | null {
  return CHAPTERS[chapterIndex(stepId)]?.title ?? null
}

/** The chapters in order with what they are made of, for the tests. */
export const BASICS_CHAPTERS: readonly Pick<Chapter, 'title' | 'ids'>[] = CHAPTERS

export const basicsTour: TourDefinition = {
  id: 'basics',
  // The page and the menu are behind an open card.
  available: (ctx) => (ctx.openTaskId ? OUTSIDE_TASK : true),
  steps: (ctx, from) => {
    const steps: TourStep[] = []
    let screen = ctx
    let start = Math.max(0, chapterIndex(from))
    // Installation is now last: resuming on a computer/from the app icon must still offer an ending, not an empty tour.
    if (CHAPTERS[start] === installChapter && !needsPhoneInstall()) start = CHAPTERS.indexOf(menuChapter)
    for (const chapter of CHAPTERS.slice(start)) {
      steps.push(...chapter.steps(screen).map((step) => ({ ...step, chapter: chapter.title })))
      screen = chapter.after(screen)
    }
    return steps
  },
}
