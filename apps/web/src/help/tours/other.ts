import type { AdminRight } from '@task-manager/shared/model'
import { PRODUCT_NAME } from '../../brand'
import { ADMIN_TABS, adminTabsFor, type AdminTab } from '../../admin/tabs'
import type { TourContext, TourDefinition, TourStep } from '../engine/types'
import { isAndroidDevice, isInstalledApp, isIosDevice, isTouchScreen, pushDevice, type PushDevice } from './device'
import androidInstall from '../images/android-install-highlight.svg?no-inline'
import iphoneHomeScreen from '../images/iphone1-home-highlight.svg?no-inline'
import iphoneShare from '../images/iphone2-share-highlight.svg?no-inline'
import { goToSection, OUTSIDE_TASK } from './steps'

// «Показать» of the questions about notifications and «Настройки», Telegram, «Рейтинг», «Роадмап» and «Администрирование» (wave D, S4):
// the ids are those of help.ts. A tour only explains: it taps nothing that writes or opens a system window («Включить уведомления»,
// «Прислать тестовое», «Установить приложение», «Прочитать все», «Подключить Telegram», «Отключить», the «?» of «Рейтинг», the buttons of
// the admin tabs) and opens no task, chat or employee card. What it does open: a section, a tab or the list under the bell (it
// reads nothing by itself). The texts follow the answers of
// help.ts and the labels on the screens; the two steps of notifications on the phone and of the rating are those of
// the onboarding guide.

/** The page and the menu are behind an open card: a question about a section says where to start. */
const onThePage = (ctx: TourContext): boolean | string => (ctx.openTaskId ? OUTSIDE_TASK : true)

function explain(id: string, anchor: string | readonly string[], title: string, body: string): TourStep {
  return { id, anchor, kind: 'explain', title, body }
}

// ---- The bell and the list under it ----

/** The bell itself: lit, not tapped (the visible one of the two copies — the phone bar, the head of the menu). */
const bell = (title: string, body: string): TourStep => explain('bell', 'nav.bell', title, body)

const noticesAll: TourDefinition = {
  id: 'notices-all',
  available: onThePage,
  steps: () => [
    // The list opens in a window and reads nothing by itself: only a tap on an item or «Прочитать все» does.
    {
      id: 'to-feed',
      anchor: 'nav.bell',
      kind: 'go',
      title: 'Откройте уведомления',
      body: 'Нажмите на колокольчик — или «Далее», и список откроется. Открытый список ничего не отмечает прочитанным.',
    },
    explain(
      'list',
      ['notices.item', 'notices.empty'],
      'Уведомления по дням',
      'Здесь всё, что случилось с вашими задачами и чатами, новое сверху; непрочитанные отмечены точкой. Нажатие на строку откроет задачу или чат — после показа.',
    ),
    explain(
      'actions',
      'notices.actions',
      'Две кнопки над списком',
      '«Прочитать все» отметит всё прочитанным, а «Настройки» откроют раздел «Настройки» — там выбирают, что приходит на телефон. Показ их не нажимает.',
    ),
  ],
}

// ---- «Настройки»: what is sent, and how ----

const noticesDigest: TourDefinition = {
  id: 'notices-digest',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('settings', ctx),
    explain(
      'prefs',
      'settings.prefs',
      'Что присылать пушем',
      'Для каждого вида уведомлений здесь выбирают, как он придёт на телефон. В колокольчике всё видно сразу — независимо от этого выбора.',
    ),
    explain(
      'digest',
      'settings.row-optional',
      'Выберите «Сводкой в 18:00»',
      'У нужного вида, например «Упоминания в чатах», выберите «Сводкой в 18:00»: вместо отдельных пушей в 18:00 по Москве придёт одно — «Сводка за день» с числом событий по видам. У каждого вида выбор свой.',
    ),
  ],
}

const noticesRequired: TourDefinition = {
  id: 'notices-required',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('settings', ctx),
    explain(
      'required',
      'settings.row-required',
      'Эти уведомления отключить нельзя',
      'У «Новая задача для меня» и ещё нескольких видов стоит пометка «отключить нельзя»: выбрать можно только «Сразу» или «Сводкой в 18:00». Так устроены новые задачи, отказы, изменения, переносы срока, напоминания, просрочка и «Горит».',
    ),
    explain(
      'optional',
      'settings.row-optional',
      'А эти можно отключить',
      'У остальных видов, например «Упоминания в чатах» или «Пятёрка недели», есть и «Не присылать». «Напомнить» от постановщика приходит всегда и сразу — его нет в этом списке.',
    ),
  ],
}

// ---- Push on this device: the text follows what the browser says (device.ts) ----

/** What the card «Уведомления на этом устройстве» means for this device, and what to do (the states of device.ts). */
export const PUSH_STATE: Record<PushDevice, string> = {
  demo: 'На тестовом сайте нет сервера, поэтому уведомления не приходят. В рабочей версии здесь нажимают «Включить уведомления» и разрешают их в запросе телефона.',
  'ios-install':
    'Сейчас здесь «Нужно установить приложение»: на iPhone уведомления приходят только в приложение, установленное на экран «Домой». Установите его по шагам выше и включите уведомления уже в нём.',
  unsupported:
    `Сейчас здесь «Не поддерживается»: этот браузер не умеет получать push-уведомления. Откройте ${PRODUCT_NAME} в другом браузере, например в Chrome. В колокольчике уведомления видны всё равно.`,
  denied:
    'Сейчас здесь «Запрещено в браузере»: уведомления запрещены для этого устройства. Разрешите их для сайта в настройках браузера или телефона и обновите страницу.',
  default:
    'Чтобы получать пуши, после показа нажмите «Включить уведомления» и разрешите их в запросе телефона: сам показ ничего не включает. Нужный статус — «Включены на этом устройстве».',
  granted:
    'Разрешение выдано, но этого мало: нужен статус «Включены на этом устройстве». Если там «Выключены», нажмите «Включить уведомления»; доставку проверит «Прислать тестовое».',
}

/** What to look at when nothing arrives: a state that explains it gets its own text, the rest a checklist. */
const DIAGNOSIS =
  'Нужен статус «Включены на этом устройстве». «Выключены» — нажмите «Включить уведомления»; «Запрещено в браузере» — разрешите сайт в настройках телефона и обновите страницу. Нажмите «Прислать тестовое» и проверьте доставку. На MIUI 12.5 сначала получите тестовое уведомление, чтобы появилась категория сайта, затем включите для неё звук в настройках телефона. Названия пунктов различаются; звук зависит и от громкости, и от «Не беспокоить».'

const startEnablePush: TourDefinition = {
  id: 'start-enable-push',
  available: onThePage,
  steps: (ctx) => [
    // Two steps of the spec (§9): the bell works whatever the phone allows, the card is the phone's own business.
    bell(
      'События внутри приложения',
      'Колокольчик собирает все уведомления и доступен независимо от того, разрешены ли пуши на телефоне: это разные вещи.',
    ),
    ...goToSection('settings', ctx),
    explain('device', 'settings.push', 'Доставка на телефон', PUSH_STATE[pushDevice()]),
  ],
}

const startNoNotifications: TourDefinition = {
  id: 'start-no-notifications',
  available: onThePage,
  steps: (ctx) => {
    const state = pushDevice()
    return [
      bell(
        'Сначала — колокольчик',
        'В нём видны все уведомления, даже те, что не дошли до телефона. Свои собственные действия уведомлений вам не присылают.',
      ),
      ...goToSection('settings', ctx),
      explain('device', 'settings.push', 'Статус на этом устройстве', state === 'default' || state === 'granted' ? DIAGNOSIS : PUSH_STATE[state]),
      explain(
        'prefs',
        'settings.prefs',
        'Что присылать пушем',
        'Проверьте, что у нужного вида не стоит «Сводкой в 18:00» или «Не присылать». И не выключены ли уведомления для «Задачи» в самом телефоне.',
      ),
    ]
  },
}

// ---- Installing the app ----

/** The install card says what to do on this very phone; so does the text. On a computer it tells of both phones in a line each. */
export function installText(): string {
  if (isIosDevice())
    return 'На iPhone и iPad откройте сайт в Safari. Нажмите «Поделиться» — квадрат со стрелкой вверх на панели браузера (обычно внизу экрана). Прокрутите список действий и выберите «На экран «Домой»», затем нажмите «Добавить». На экране «Домой» появится значок «Задачи»: запускайте приложение с него. Для уведомлений нужны установленное приложение и iOS/iPadOS 16.4 или новее.'
  if (isAndroidDevice())
    return 'На Android откройте сайт в Chrome. В меню приложения (≡) внизу выберите «Установить приложение» или нажмите одноимённую кнопку в этой карточке, если она есть, и подтвердите установку. Если вместо окна установки появилась инструкция, откройте меню Chrome (⋮ справа от адреса) → «Установить и создать ярлык» → «Установить». В других версиях пункт может называться «Установить приложение» или «Добавить на главный экран». Запускайте «Задачи» со значка на главном экране.'
  return 'Карточка подскажет, как установить приложение на этом устройстве. На iPhone откройте сайт в Safari: «Поделиться» (квадрат со стрелкой вверх) → «На экран «Домой»» → «Добавить»; на Android — меню приложения (≡) → «Установить приложение» → подтверждение установки. Затем запускайте «Задачи» со значка на экране телефона.'
}

/** Illustrations highlight the required action; Safari share comes before the home-screen action. */
export function installSteps(): TourStep[] {
  if (isIosDevice())
    return [
      {
        id: 'install',
        kind: 'explain',
        title: 'iPhone: нажмите «Поделиться»',
        body: 'На iPhone откройте сайт в Safari. Нажмите «Поделиться» — квадрат со стрелкой вверх. Нужная кнопка выделена жёлтым.',
        image: { src: iphoneShare, alt: 'Панель Safari: кнопка «Поделиться» выделена жёлтой рамкой.', width: 600, height: 200 },
      },
      {
        id: 'install-home-screen',
        kind: 'explain',
        title: 'Добавьте на экран «Домой»',
        body: 'Прокрутите меню «Поделиться». Выберите «На экран «Домой»» → «Добавить». Затем запускайте «Задачи» со значка на экране телефона.',
        image: { src: iphoneHomeScreen, alt: 'Пункт «На экран «Домой»» выделен жёлтой рамкой.', width: 600, height: 200 },
      },
    ]
  if (isAndroidDevice())
    return [
      {
        id: 'install',
        kind: 'explain',
        title: 'Установка на Android',
        body: 'На Android откройте меню приложения (≡) → «Установить приложение» и подтвердите установку. Запускайте «Задачи» со значка.',
        image: { src: androidInstall, alt: 'Пункт «Установить приложение» выделен жёлтой рамкой.', width: 600, height: 200 },
      },
    ]
  return [explain('install', 'settings.install', 'Приложение на этом устройстве', installText())]
}

const startInstallPhone: TourDefinition = {
  id: 'start-install-phone',
  // An installed app has no card of installing: there is nothing to point at.
  available: (ctx) => (ctx.openTaskId ? OUTSIDE_TASK : isInstalledApp() ? 'Приложение уже установлено на это устройство — показывать установку нечего.' : true),
  steps: (ctx) => {
    const way = goToSection('settings', ctx)
    // The link in the menu stands wherever the browser can install (or the iPhone has the steps): its place is shown with the menu open.
    const inMenu: TourStep[] =
      way.length === 2 && (isIosDevice() || isAndroidDevice())
        ? [
            explain(
              'menu-install',
              'menu.install',
              'Установить можно и отсюда',
              'В меню тоже есть «Установить приложение»: оно откроет окно браузера или шаги в разделе «Настройки». Показ его не нажимает.',
            ),
          ]
        : []
    return [...way.slice(0, 1), ...inMenu, ...way.slice(1), ...installSteps()]
  },
}

// ---- Signing out ----

const startLogout: TourDefinition = {
  id: 'start-logout',
  available: onThePage,
  steps: (ctx) => [
    // The menu of a desktop is on screen; a phone keeps it behind «≡».
    ...(ctx.phone
      ? [
          {
            id: 'menu',
            anchor: 'nav.menu',
            kind: 'go',
            title: 'Откройте меню',
            body: 'Выход — внизу меню: нажмите ≡ вверху слева или «Далее».',
          } satisfies TourStep,
        ]
      : []),
    explain(
      'logout',
      'menu.logout',
      'Выйти — внизу меню',
      '«Выйти» закроет вход только на этом устройстве: уведомления на него перестанут приходить, пока вы не войдёте снова. «Выйти на всех устройствах» закроет вход везде, включая это, — на случай потерянного телефона.',
    ),
  ],
}

// ---- Telegram: the bot is a feature of the server ----

const NO_BOT = 'Бот Telegram на этом сервере не подключён — показывать нечего.'
const withBot = (ctx: TourContext): boolean | string => (ctx.telegram ? onThePage(ctx) : NO_BOT)

function openNotificationSettings(ctx: TourContext): TourStep[] {
  return [
    ...goToSection('settings', ctx),
    {
      id: 'to-notifications',
      anchor: 'nav.settings-notifications',
      kind: 'go',
      title: 'Откройте «Уведомления»',
      body: 'Нажмите «Уведомления» — или «Далее».',
    },
  ]
}

const telegramConnect: TourDefinition = {
  id: 'telegram-connect',
  available: withBot,
  steps: (ctx) => [
    ...openNotificationSettings(ctx),
    explain(
      'prefs-telegram',
      'settings.row-telegram',
      'Что приходит в Telegram',
      'В колонке Telegram для каждого вида уведомлений выберите «Сразу», «Сводкой в 18:00» или «Не присылать». Подключение бота находится на этой же вкладке.',
    ),
    explain(
      'telegram',
      'profile.telegram',
      'Подключите бота',
      'Нажмите «Подключить Telegram», затем «Открыть @…» и в боте — «Запустить». Здесь появится «Подключено». Ссылка действует 10 минут и срабатывает один раз. Если срок прошёл, нажмите «Новая ссылка».',
    ),
  ],
}

const telegramDisconnect: TourDefinition = {
  id: 'telegram-disconnect',
  available: withBot,
  steps: (ctx) => [
    ...openNotificationSettings(ctx),
    explain(
      'telegram',
      'profile.telegram',
      'Отключить Telegram',
      'Нажмите «Отключить» и подтвердите действие. Если хотите убрать только часть сообщений, в настройках доставки выберите «Не присылать» у нужных видов.',
    ),
  ],
}

// ---- «Рейтинг» ----

function openRating(ctx: TourContext): TourStep[] {
  return [
    ...(ctx.section === 'rating' ? [] : goToSection('pulse', ctx)),
    {
      id: 'to-pulse-rating',
      anchor: 'nav.pulse-rating',
      kind: 'go',
      title: 'Откройте «Рейтинг»',
      body: 'Нажмите вкладку «Рейтинг» — или «Далее».',
    },
  ]
}

const ratingHow: TourDefinition = {
  id: 'rating-how',
  available: onThePage,
  steps: (ctx) => [
    ...openRating(ctx),
    explain(
      'period',
      'rating.period',
      'Выберите период',
      'Выберите готовый период или укажите даты. Ваша строка выделена. Сотрудники без задач, вошедших в рейтинг за этот период, перечислены без места.',
    ),
    explain(
      'rules',
      'rating.info',
      'Посмотрите правила',
      'Раскройте «Как начисляются баллы», чтобы посмотреть награды и штрафы. Окончательное удаление задачи исключает её баллы у всех связанных сотрудников за любой период. Опубликованная «Пятёрка недели» сохраняется.',
    ),
  ],
}

const ratingTop5Poll: TourDefinition = {
  id: 'rating-top5-poll',
  available: onThePage,
  steps: (ctx) => [
    ...openRating(ctx),
    explain(
      'poll',
      'rating.poll',
      'Опрос коллег',
      'Если опрос открыт, нажмите «Голосовать», чтобы открыть окно выбора. Выберите коллегу и нажмите «Проголосовать». Голос один и анонимный, за себя голосовать нельзя. Опрос открывается в среду в 12:00. Пятёрку недели публикуют в общем чате в 16:00 последнего рабочего дня недели.',
    ),
  ],
}

// ---- «Роадмап» ----

/** A row as the layout draws it; the drag of the end only where there is a pointer (not on a phone, nor on any touch screen). */
function roadmapRowText(ctx: TourContext): string {
  const where = 'Слева — закреплённое название, срок и пометки «Горит» и «Просрочено». Справа — полоса от дня постановки до срока.'
  const rest = 'Подзадачи идут строками под своей задачей, вертикальная линия — сегодня. Нажатие на название или полосу открывает задачу.'
  const end = ctx.phone || isTouchScreen() ? 'Шкалу листают вбок.' : 'Срок можно потянуть за правый край полосы — тем, кто меняет его в карточке.'
  return `${where} ${rest} ${end}`
}

const roadmapWhat: TourDefinition = {
  id: 'roadmap-what',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('roadmap', ctx),
    // The names stick to the left of the board and are lit instead of the bars (a bar may be scrolled under them): a tap on the
    // name or on the bar opens the task, a drag of the end changes its due day — the tour does neither.
    explain('row', 'roadmap.label', 'Одна строка — одна задача', roadmapRowText(ctx)),
    explain(
      'toolbar',
      'roadmap.toolbar',
      'Масштаб и группировка',
      'Откройте «Отображение и фильтры». Здесь можно выбрать масштаб, группировку, подразделение и статус. Масштаб и группировка запомнятся на этом устройстве. Для просмотра закрытых задач включите «Показывать завершённые» и примените настройки.',
    ),
    explain(
      'nav',
      'roadmap.nav',
      'Двигайте шкалу',
      'Кнопки «‹» и «›» сдвигают шкалу назад и вперёд, «Сегодня» возвращает к текущему дню.',
    ),
  ],
}

// ---- «Администрирование»: every tab is for the holders of its right (admin/tabs.ts) ----

/** Whoever has the right (an administrator and the owner have all of them); without it there is no question and no button. */
const withRight =
  (right: AdminRight | null) =>
  (ctx: TourContext): boolean | string => {
    const allowed = right === null ? ctx.showAdmin : ctx.caps.rights.includes(right)
    return allowed ? onThePage(ctx) : false
  }

const tabsOf = (ctx: TourContext) => adminTabsFor(ctx.me)

/** The way to a tab: its button, which only switches the tab. With one tab the page has no switch, and that tab is open already. */
function goToTab(id: AdminTab, ctx: TourContext): TourStep[] {
  const tab = ADMIN_TABS.find((item) => item.id === id)
  if (!tab || tabsOf(ctx).length < 2) return []
  return [
    {
      id: 'to-tab',
      anchor: `nav.admin-${id}`,
      kind: 'go',
      title: `Откройте «${tab.label}»`,
      body: `Нажмите вкладку «${tab.label}» — или «Далее».`,
    },
  ]
}

/** What the first of the person's tabs is made of, for the one who has nothing but it. */
const TAB_CONTENT: Record<AdminTab, string> = {
  users: 'admin.users-intro',
  directions: 'nav.admin-directions',
  rights: 'admin.rights-intro',
  places: 'admin.place-add',
  disabled: 'admin.disabled-intro',
  groups: 'admin.groups-intro',
  journal: 'admin.journal-filter',
}

const adminWhat: TourDefinition = {
  id: 'admin-what',
  available: withRight(null),
  steps: (ctx) => {
    const tabs = tabsOf(ctx)
    const first = tabs[0]
    const names = tabs.map((tab) => `«${tab.label}»`).join(', ')
    return [
      ...goToSection('admin', ctx),
      tabs.length > 1
        ? explain(
            'tabs',
            'admin.tabs',
            'Вкладки — по вашим правам',
            `У вас: ${names}. Каждая вкладка видна только тем, у кого есть её право, — остальные скрыты.`,
          )
        : explain(
            'tabs',
            first ? TAB_CONTENT[first.id] : 'nav.admin',
            first ? `Ваша вкладка — «${first.label}»` : 'Права по вкладкам',
            'Раздел виден по правам, и вам открыта одна вкладка. Другие видны тем, у кого есть их право.',
          ),
      ...(tabs.some((tab) => tab.id === 'journal')
        ? [
            explain(
              'journal',
              'nav.admin-journal',
              'Журнал — след каждого изменения',
              'Все изменения людей, прав, отделов, офисов и чужих групп записываются в «Журнал»: кто, когда, что было и что стало. Запись нельзя изменить или удалить.',
            ),
          ]
        : []),
    ]
  },
}

const adminRights: TourDefinition = {
  id: 'admin-rights',
  available: withRight('grant_rights'),
  steps: (ctx) => [
    ...goToSection('admin', ctx),
    ...goToTab('rights', ctx),
    // A person's rights are in their card (the block «Права администратора»): the tour opens no other person's card, so it says so
    // at the line of the tab that names it.
    explain(
      'person',
      'admin.rights-intro',
      'Права человека — в его карточке',
      'Откройте карточку сотрудника: блок «Права администратора» — у каждого права «Да», «Нет» или «Как у отдела». Выдавать можно только те права, что есть у вас; свои и права собственника менять нельзя.',
    ),
    explain(
      'unit',
      'admin.unit-row',
      'Права отдела',
      'У отдела видно, сколько в нём людей и какие права он выдаёт. «Права» откроет окно с галочками: отмеченное получают все в отделе, но личное «Да» или «Нет» человека сильнее.',
    ),
  ],
}

const adminPlaces: TourDefinition = {
  id: 'admin-places',
  available: withRight('manage_units'),
  steps: (ctx) => [
    ...goToSection('admin', ctx),
    ...goToTab('places', ctx),
    explain(
      'add',
      'admin.place-add',
      'Новое подразделение',
      'В «Структура компании» переключаются подразделения, отделы и офисы. Впишите название подразделения и нажмите «Добавить». У подразделения можно выбрать несколько существующих офисов; общий физический офис не нужно создавать повторно.',
    ),
    explain(
      'row',
      'admin.place-row',
      'Связи, архив и удаление',
      '«Изменить» открывает название и офисы. Перед архивом или удалением показаны связи. Используемое подразделение можно архивировать, а удалить — только после явного переноса связей. У отдела отдельно меняют охват и руководителя через предварительный просмотр.',
    ),
    explain(
      'fill',
      'admin.structure-tabs',
      'Заполнить пустые офисы',
      'После показа откройте «Офисы». Там меняются адрес и обслуживаемые подразделения. «Заполнить пустые офисы по руководителям» ставит людям без офиса офис руководителя; заполненные не меняются. За нажатие заполняется один уровень структуры.',
    ),
  ],
}

const adminDisabled: TourDefinition = {
  id: 'admin-disabled',
  available: withRight('block'),
  steps: (ctx) => [
    ...goToSection('admin', ctx),
    ...goToTab('disabled', ctx),
    explain(
      'intro',
      'admin.disabled-intro',
      'Отключённые сотрудники',
      'Вернуть учётку можно сразу: пароль и код из приложения прежние, а Telegram и нейросети придётся подключить заново.',
    ),
    explain(
      'row',
      'admin.disabled-row',
      'Вернуть',
      '«Вернуть» — у нужного человека. Если его руководитель тоже отключён, сначала верните руководителя или переведите человека к другому. Администратора и того, у кого есть права, которых нет у вас, вернуть нельзя.',
    ),
  ],
}

const adminGroups: TourDefinition = {
  id: 'admin-groups',
  available: withRight('manage_groups'),
  steps: (ctx) => [
    ...goToSection('admin', ctx),
    ...goToTab('groups', ctx),
    explain(
      'row',
      'admin.group-row',
      'Все группы компании',
      'Видно название, создателя и число участников — без переписки и состава. «Удалить» убирает группу у всех участников; переписка не удаляется.',
    ),
    explain(
      'deleted',
      'admin.groups-deleted',
      'Удалённые группы',
      'Удалённые лежат ниже: «Восстановить» возвращает группу со всей историей. Читать чужие группы и личные чаты нельзя ни с какими правами.',
    ),
  ],
}

const adminJournal: TourDefinition = {
  id: 'admin-journal',
  available: withRight('grant_rights'),
  steps: (ctx) => [
    ...goToSection('admin', ctx),
    ...goToTab('journal', ctx),
    explain(
      'filter',
      'admin.journal-filter',
      'Вид действия',
      'Выбор «Вид действия» оставит записи одного вида, «Обновить» загрузит свежие. Новые записи сверху, старые — по кнопке «Показать ещё».',
    ),
    explain(
      'entry',
      'admin.journal-entry',
      'Что в записи',
      'В записи: когда, на каком основании («по структуре», «администратор», «собственник» или название права), что сделано, над кем и кем, что было и что стало. Запись нельзя изменить или удалить.',
    ),
  ],
}

export const otherTours: readonly TourDefinition[] = [
  noticesAll,
  noticesDigest,
  noticesRequired,
  startInstallPhone,
  startEnablePush,
  startNoNotifications,
  startLogout,
  telegramConnect,
  telegramDisconnect,
  ratingHow,
  ratingTop5Poll,
  roadmapWhat,
  adminWhat,
  adminRights,
  adminPlaces,
  adminDisabled,
  adminGroups,
  adminJournal,
]
