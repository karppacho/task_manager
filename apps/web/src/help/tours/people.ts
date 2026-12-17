import type { TourContext, TourDefinition, TourStep } from '../engine/types'
import { goToSection, openOwnProfile, OUTSIDE_TASK } from './steps'

// «Показать» of the questions about «Сотрудники», one's own card (photo, schedule, AI assistants), the pulse and the chats list
// (wave D, S3): the ids are those of help.ts. A tour never opens a chat or someone else's card, and taps nothing that writes or
// opens a system window (a photo, «Написать», «Отключить», «Создать …»): those steps only explain. The texts of the profile
// steps are the onboarding guide, set against the screens of 02.11.

/** The page and the menu are behind an open task card: these tours run outside it. */
const outsideTask = (ctx: TourContext): boolean | string => (ctx.openTaskId ? OUTSIDE_TASK : true)

/**
 * A person of the list, or of the tree when «Структура» is on screen: the first one stands for all of them (a long list leaves no
 * room for the hint beside it). Only one of the two is ever rendered.
 */
const PERSON = ['people.person', 'people.tree-person'] as const

// ---- «Обзор» ----

const openColleagueSearch = (): TourStep => ({
  id: 'to-colleague-search',
  anchor: 'nav.people-list',
  kind: 'go',
  title: 'Откройте «Поиск коллег»',
  body: 'Нажмите вкладку «Поиск коллег» — или «Далее».',
})

const peopleFind: TourDefinition = {
  id: 'people-find',
  available: outsideTask,
  steps: (ctx) => [
    ...goToSection('people', ctx),
    openColleagueSearch(),
    {
      id: 'search',
      anchor: 'people.search',
      kind: 'explain',
      title: 'Поиск по имени и роли',
      body: 'Введите имя, фамилию или роль — список сразу сузится.',
    },
    {
      id: 'person',
      anchor: PERSON,
      kind: 'explain',
      title: 'Карточка человека',
      body: 'Нажатие на человека открывает его карточку: «Телефон», «Почта», «График», «Руководитель». Телефон и почту каждый заполняет сам, поэтому там может быть прочерк.',
    },
  ],
}

const peopleStructure: TourDefinition = {
  id: 'people-structure',
  available: outsideTask,
  steps: (ctx) => [
    ...goToSection('people', ctx),
    // A tab opens without writing anything: «Далее» may tap it for the person.
    {
      id: 'to-structure',
      anchor: 'nav.people-structure',
      kind: 'go',
      title: 'Откройте «Дерево подчинения»',
      body: 'Нажмите вкладку «Дерево подчинения» — или «Далее».',
    },
    {
      id: 'tree',
      anchor: 'people.tree-person',
      kind: 'explain',
      title: 'Кто кому подчиняется',
      body: 'Дерево идёт от собственника вниз, у каждого указана роль. Стрелки ▾ и ▸ сворачивают ветки, а нажатие на человека открывает его карточку. Строка «Имя или роль» ищет и здесь.',
    },
  ],
}

const peopleWrite: TourDefinition = {
  id: 'people-write',
  available: outsideTask,
  steps: (ctx) => [
    ...goToSection('people', ctx),
    // «Написать» creates the personal chat and opens it: it is in the card, which this tour does not open.
    {
      id: 'write',
      anchor: PERSON,
      kind: 'explain',
      title: '«Написать» — в карточке человека',
      body: 'Откройте карточку коллеги и нажмите «Написать». Переписка появится в разделе «Личные чаты». Там можно сразу нажать «Написать коллеге», чтобы открыть диалог с любым другим действующим сотрудником. Если вы уже переписывались, откроется тот же диалог.',
    },
  ],
}

// The form opens in the page and asks the server for nothing: «Пригласить» is a «переход»; «Создать и получить ссылку» is only
// explained. Those without reports and without the right have no button (and no question): `false`.
const peopleInvite: TourDefinition = {
  id: 'people-invite',
  available: (ctx) => (ctx.caps.hasReports || ctx.caps.isAdmin ? outsideTask(ctx) : false),
  steps: (ctx) => [
    ...goToSection('people', ctx),
    openColleagueSearch(),
    {
      id: 'to-invite',
      anchor: 'nav.people-invite',
      kind: 'go',
      title: 'Откройте форму приглашения',
      body: 'Нажмите «Пригласить» — или «Далее», и форма откроется сама.',
    },
    {
      id: 'invite-who',
      anchor: 'people.invite-who',
      kind: 'explain',
      title: 'Кого приглашаем',
      // Lit: the name and the login (a box short enough for the hint beside it on a phone); the text goes on to the fields below it.
      // With the right «Менять руководителя, отдел и офис» the form asks for the manager; without it the person goes under the inviter.
      body: ctx.caps.rights.includes('set_structure')
        ? 'Впишите «Имя», «Фамилия» и «Логин» — латиницей, например member01. Ниже — «Роль в компании» и «Руководитель», под которым будет работать человек; «Отдел» и «Офис» — по желанию.'
        : 'Впишите «Имя», «Фамилия» и «Логин» — латиницей, например member01. Ниже — «Роль в компании»: человек сам подтвердит или перепишет её при регистрации. Новый сотрудник встаёт под вас.',
    },
    {
      id: 'invite-submit',
      anchor: 'people.invite-submit',
      kind: 'explain',
      title: 'Ссылка для входа',
      body: 'После «Создать и получить ссылку» скопируйте ссылку и передайте человеку лично: она действует трое суток и срабатывает один раз. Сейчас показ ничего не создаёт.',
    },
  ],
}

// ---- One's own card: photo, schedule, contacts (§9), the AI assistants, the pulse block ----

const hasPhoto = (ctx: TourContext): boolean => !!ctx.me.avatarVersion

// The lit place is the buttons beside the picture: «Добавить фото» opens the system's file picker at once, so it is only explained.
const photo = (ctx: TourContext, title: string, none: string, has: string): TourStep => ({
  id: 'photo',
  anchor: 'profile.photo',
  kind: 'explain',
  title,
  body: hasPhoto(ctx) ? has : none,
})

const schedule = (title: string, body: string): TourStep => ({ id: 'schedule', anchor: 'profile.schedule', kind: 'explain', title, body })

const profileCard: TourDefinition = {
  id: 'profile-card',
  available: outsideTask,
  steps: (ctx) => [
    ...openOwnProfile(ctx),
    photo(
      ctx,
      'Сделайте профиль узнаваемым',
      'Добавьте фото, чтобы коллегам было проще узнать вас в задачах и чате.',
      'Фото можно сменить или убрать в своей карточке.',
    ),
    schedule('Укажите рабочий график', 'Выберите рабочие дни, время и формат работы — кнопка «Изменить» в этой строке. График видят все коллеги.'),
    {
      id: 'contacts',
      anchor: 'profile.contacts',
      kind: 'explain',
      title: 'Проверьте данные',
      body: 'Проверьте «Телефон» и «Почта» и при необходимости поправьте — «Изменить» рядом с полем. Эти контакты видят все коллеги.',
    },
  ],
}

const profilePhoto: TourDefinition = {
  id: 'profile-photo',
  available: outsideTask,
  steps: (ctx) => [
    ...openOwnProfile(ctx),
    photo(
      ctx,
      'Фото в профиле',
      'Добавьте фото, чтобы коллегам было проще узнать вас в задачах и чате. «Добавить фото» открывает выбор картинки — JPG, PNG или WebP: приложение само обрежет её до квадрата.',
      'Фото можно сменить или убрать в своей карточке: «Сменить фото» и «Убрать фото» — рядом с ним. Новую картинку приложение само обрежет до квадрата.',
    ),
  ],
}

const profileSchedule: TourDefinition = {
  id: 'profile-schedule',
  available: outsideTask,
  steps: (ctx) => [
    ...openOwnProfile(ctx),
    schedule(
      'Укажите рабочий график',
      'В строке «График» нажмите «Изменить», отметьте рабочие дни, время начала и конца дня и формат — офис, гибрид или удалёнка — и нажмите «Сохранить». График видят все сотрудники.',
    ),
  ],
}

const openConnections = (ctx: TourContext): TourStep[] => [
  ...goToSection('settings', ctx),
  {
    id: 'to-ai-connections',
    anchor: 'nav.settings-connections',
    kind: 'go',
    title: 'Откройте «AI и подключения»',
    body: 'Нажмите «AI и подключения» — или «Далее».',
  },
]

// «Отключить» takes the assistant's access away at once and the connection itself goes through the assistant's own window: both are
// only explained. With nothing connected the block shows the address to paste, with something — the list.
const aiConnect: TourDefinition = {
  id: 'ai-connect',
  available: outsideTask,
  steps: (ctx) => [
    ...openConnections(ctx),
    {
      id: 'ai',
      anchor: 'profile.ai',
      kind: 'explain',
      title: 'Подключённые нейросети',
      body: 'Пока ничего не подключено, здесь виден адрес Task manager: его вставляют в нейросеть — в Claude это Настройки → Коннекторы → Добавить свой коннектор. Потом на странице Task manager войдите и нажмите «Разрешить».',
    },
  ],
}

const aiDisconnect: TourDefinition = {
  id: 'ai-disconnect',
  available: outsideTask,
  steps: (ctx) => [
    ...openConnections(ctx),
    {
      id: 'ai',
      anchor: 'profile.ai',
      kind: 'explain',
      title: 'Отключить нейросеть',
      body: 'Каждая подключённая нейросеть стоит в списке с кнопкой «Отключить»: после подтверждения она сразу теряет доступ к вашим задачам. Рядом видно, когда её подключили и когда использовали в последний раз.',
    },
  ],
}

// ---- «Пульс» ----

const pulseWhat: TourDefinition = {
  id: 'pulse-what',
  available: outsideTask,
  steps: (ctx) =>
    ctx.showPulse
      ? [
          ...goToSection('pulse', ctx),
          {
            id: 'to-pulse-load',
            anchor: 'nav.pulse-load',
            kind: 'go',
            title: 'Откройте вкладку «Нагрузка»',
            body: 'Нажмите вкладку «Нагрузка» — или «Далее». Здесь видно, что происходит с задачами команды сейчас.',
          },
          {
            id: 'pulse-table',
            anchor: 'pulse.block',
            kind: 'explain',
            title: 'Нагрузка команды',
            body: 'В строке сотрудника видно, сколько задач в работе, ждут принятия, просрочено и на проверке. Нажмите на имя, чтобы открыть карточку, или на стрелку, чтобы посмотреть задачи и подробности нагрузки.',
          },
          {
            id: 'to-pulse-results',
            anchor: 'nav.pulse-results',
            kind: 'go',
            title: 'Откройте «Результаты»',
            body: 'Нажмите вкладку «Результаты» — или «Далее», чтобы посмотреть выполненные задачи, сроки, возвраты и переносы.',
          },
          {
            id: 'pulse-period',
            anchor: 'rating.period',
            kind: 'explain',
            title: 'Выберите период',
            body: 'Для отчёта можно выбрать готовый период или указать даты. Кольцо эффективности показывает последние 30 дней при любом выбранном периоде.',
          },
        ]
      : [
          ...openOwnProfile(ctx),
          {
            id: 'pulse-block',
            anchor: 'pulse.block',
            kind: 'explain',
            title: 'Пульс и загрузка',
            body: 'Свёрнутый блок показывает загрузку и число открытых задач. Нажмите на заголовок после показа, чтобы увидеть выполненные задачи и время реакции.',
          },
        ],
}

// ---- «Чаты» ----

// Rows of the list are not tapped (an open chat is marked read), nor «Новая группа» (it opens a form with a field in focus):
// everything here is explained. «Общий чат» is a menu item: on a desktop the menu is on screen, on a phone the way to «Чаты» opens it
// (its last step is the item «Чаты», just after it).
const chatsGeneralGroup: TourDefinition = {
  id: 'chats-general-group',
  available: outsideTask,
  steps: (ctx) => {
    const way = goToSection('chats', ctx, {
      body: 'Откройте «Личные чаты», где собраны переписки с коллегами и группы. Можно также нажать «Далее» для перехода.',
    })
    const general: TourStep[] =
      ctx.phone && way.length === 0
        ? []
        : [
            {
              id: 'general-chat',
              anchor: 'nav.chat',
              kind: 'explain',
              title: 'Общий чат — в меню',
              body: 'Это отдельный пункт меню: общий чат читают и пишут в нём все сотрудники.',
            },
          ]
    return [
      ...way.slice(0, -1),
      ...general,
      ...way.slice(-1),
      {
        id: 'new-group',
        anchor: 'chats.new-group',
        kind: 'explain',
        title: 'Новая группа',
        body: 'Группу создаёт любой сотрудник: «Новая группа» → «Название» (обязательно) → «Участники» → «Создать». Переименовать её, добавить людей, закрыть или удалить могут создатель и администратор.',
      },
      ...(ctx.caps.rights.includes('manage_groups')
        ? [
            {
              id: 'deleted-chats',
              anchor: 'chats.deleted',
              kind: 'explain' as const,
              title: 'Удалённые чаты',
              body: 'Удалённые группы видны здесь списком, без переписки. «Восстановить» возвращает группу со всей историей.',
            },
          ]
        : []),
    ]
  },
}

export const peopleTours: readonly TourDefinition[] = [
  peopleFind,
  peopleStructure,
  peopleWrite,
  peopleInvite,
  profileCard,
  profilePhoto,
  profileSchedule,
  aiConnect,
  aiDisconnect,
  pulseWhat,
  chatsGeneralGroup,
]
