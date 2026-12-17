import { MAX_SUBTASKS_AT_CREATE } from '@task-manager/shared/model'
import type { TourContext, TourDefinition, TourStep } from '../engine/types'
import { goToBoard, goToSection, OUTSIDE_TASK } from './steps'

// «Показать» of the questions about «Задачи» and the form of a new task (wave D, S1): the ids are those of help.ts. A question of
// the card (`create-*`) asked over no open task runs here, in the form; over a card, its variant in task.ts runs.
//
// A tour only explains: it opens nothing but the form (a window that sends nothing) and the panel of «Фильтры» (on the page), takes
// no field's focus and changes no draft. The texts follow the answers of help.ts and the labels on the screens.

/** The page and the menu are behind an open card: a question about the page says where to start. */
const onThePage = (ctx: TourContext): boolean | string => (ctx.openTaskId ? OUTSIDE_TASK : true)

/** The form of a new task: over a card the question belongs to the card's own tour (task.ts), so here there is nothing to offer. */
const inTheForm = (ctx: TourContext): boolean => !ctx.openTaskId

/** The way into the form: «Задачи», then «Создать задачу». The window opens, nothing is made, nothing is sent. */
function openForm(ctx: TourContext): TourStep[] {
  return [
    ...goToSection('tasks', ctx),
    {
      id: 'to-create',
      anchor: 'nav.create-task',
      kind: 'go',
      title: 'Откройте форму',
      body: 'Нажмите «Создать задачу» — или «Далее», и форма откроется. Мы только покажем поля: ничего не создаётся и не отправляется.',
    },
  ]
}

/** An explanation of one place of the page. */
function explain(id: string, anchor: string, title: string, body: string): TourStep {
  return { id, anchor, kind: 'explain', title, body }
}

// ---- The form of a new task: the six steps of the onboarding guide, in the order of the form ----

/** Also the chapter «Новая задача» of the first-entry overview (basics.ts), under ids of its own. */
export const CREATE_STEPS: readonly TourStep[] = [
  explain(
    'title',
    'create.title',
    'Что нужно сделать?',
    'Коротко назовите результат задачи, например: «Проверить макеты перед публикацией». Название обязательно.',
  ),
  explain(
    'description',
    'create.description',
    'Добавьте подробности',
    'Укажите условия, нужные материалы и что считать готовым результатом. «Описание» можно оставить пустым.',
  ),
  explain(
    'assignees',
    'create.assignees',
    'Кто выполняет задачу?',
    'Выберите ответственного — по умолчанию это вы, а в списке только те, кому вам можно поставить задачу. Если работа общая, добавьте соисполнителей.',
  ),
  explain(
    'priority',
    'create.priority',
    'Насколько это срочно?',
    'Выберите приоритет, чтобы исполнителю было проще расставить задачи. Если ничего не менять, будет «Средний».',
  ),
  explain(
    'due',
    'create.due',
    'Укажите срок',
    'Дата в поле «Срок» обязательна. Если важно точное время, укажите его в «Время (МСК)» — время в приложении московское.',
  ),
  explain(
    'submit',
    'create.submit',
    'Проверьте и создайте',
    'Если для завершения нужен документ, отметьте «Нужен документ»; чек-лист и подзадачи — по желанию. Задача появится в системе после нажатия «Создать задачу». Сейчас обучение только показывает поля. Ничего не отправлено.',
  ),
]

const createTask: TourDefinition = {
  id: 'create-task',
  available: onThePage,
  steps: (ctx) => [...openForm(ctx), ...CREATE_STEPS],
}

// ---- The chips, the search and the views of the page ----

const tasksMine: TourDefinition = {
  id: 'tasks-mine',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...goToBoard(ctx),
    explain(
      'mine',
      'tasks.my',
      'Только ваши задачи',
      'Останутся задачи, где ответственный вы; те, где вы только соисполнитель или постановщик, сюда не входят. Нажмите «Мои задачи» ещё раз — и снова видны все доступные вам задачи. Выбор запоминается на этом устройстве.',
    ),
  ],
}

const tasksAuthored: TourDefinition = {
  id: 'tasks-authored',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...goToBoard(ctx),
    explain(
      'authored',
      'tasks.authored',
      'Поставленные вами',
      'Останутся задачи, где постановщик вы. Активен один чип из двух — «Мои задачи» или «Поставленные мной»; если не нажат ни один, видны все доступные вам задачи.',
    ),
  ],
}

const tasksSearch: TourDefinition = {
  id: 'tasks-search',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    // The one field of the header: on «Отделы» it looks for offices and people, elsewhere for tasks.
    ctx.tasksView === 'places'
      ? explain(
          'search',
          'tasks.search',
          'Поиск по офисам и людям',
          'Здесь строка ищет офисы и отделы по названию, людей — по имени и роли. Подсказка в ней говорит, что она ищет на этом уровне. Задачи ищите на «Канбане» или в «Списке».',
        )
      : explain(
          'search',
          'tasks.search',
          'Найдите нужную задачу',
          'Введите слова. Поиск идёт по названию, описанию, имени ответственного и переписке в задаче. Должны найтись все слова. При пустом результате проверьте чипы и «Фильтры». Чтобы искать среди завершённых за всё время, включите «Показывать завершённые» и нажмите «Применить».',
        ),
  ],
}

const tasksHotOverdue: TourDefinition = {
  id: 'tasks-hot-overdue',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...goToBoard(ctx),
    explain(
      'hot',
      'tasks.hot',
      'Горящие задачи',
      'Нажмите «Горит» — останутся задачи с приоритетом «Горит». Рядом число таких задач; оно считается с учётом «Мои задачи», «Поставленные мной», «Фильтров» и поиска.',
    ),
    explain(
      'overdue',
      'tasks.overdue',
      'Просроченные',
      'Нажмите «Просрочено» — останутся задачи, у которых срок прошёл; если время не указано, задача просрочена со следующего дня. Чтобы вернуть всё, нажмите «Все» или этот чип ещё раз.',
    ),
  ],
}

const tasksBoardVsList: TourDefinition = {
  id: 'tasks-board-vs-list',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    explain(
      'views',
      'tasks.views',
      ctx.placesVisible ? 'Отделы, канбан и список' : 'Канбан и список',
      `${ctx.placesVisible ? '«Отделы» — офисы и люди. ' : ''}«Канбан» — три колонки «Ожидает принятия», «В работе» и «На проверке». «Список» — таблица по отделам ответственных. Устройство запоминает вид. Для архива откройте «Фильтры», включите «Показывать завершённые» и нажмите «Применить». На доске появится колонка «Завершена», в списке — группа внизу.`,
    ),
  ],
}

// ---- «Отделы», the filters, the finished tasks ----

const tasksPlaces: TourDefinition = {
  id: 'tasks-places',
  // The view exists for those who see the screen «Отделы и офисы» only.
  available: (ctx) => (ctx.placesVisible ? onThePage(ctx) : false),
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...(ctx.tasksView === 'places'
      ? []
      : [
          {
            id: 'to-places',
            anchor: 'nav.view-places',
            kind: 'go',
            title: 'Откройте «Отделы»',
            body: 'Нажмите «Отделы» — первый вид в переключателе — или «Далее».',
          } satisfies TourStep,
        ]),
    explain(
      'offices',
      'tasks.offices',
      'Офисы по отделам',
      'Карточки собраны по отделам: у офиса — число сотрудников и открытых задач, красная плашка показывает просрочки. Над карточками два разных фильтра: «Сотрудники подразделения» и «Подразделение задачи». Нажмите карточку после показа — откроется «Команда офиса».',
    ),
    explain(
      'search',
      'tasks.search',
      'Поиск по офисам и людям',
      'Строка вверху ищет офисы и отделы по названию, людей — по имени и роли. Внутри офиса она ищет людей команды, на странице сотрудника — его задачи.',
    ),
  ],
}

const tasksFilters: TourDefinition = {
  id: 'tasks-filters',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...goToBoard(ctx),
    // The panel opens on the page and writes nothing; the tap that opens it never closes one already open (TasksPage).
    {
      id: 'to-filters',
      anchor: 'nav.filters',
      kind: 'go',
      title: 'Откройте «Фильтры»',
      body: 'Нажмите «Фильтры» — или «Далее», и откроется панель условий.',
    },
    explain(
      'filters',
      'tasks.filters',
      'Условия и сортировка',
      'Выберите «Ответственный», «Постановщик», «Отдел», «Статус», «Приоритет», «Срок» или период «Закрыта»; «Сортировка» меняет порядок. Условия складываются, число рядом с «Фильтры» показывает, сколько их включено, а «Сбросить» их убирает.',
    ),
    // The menu of a desktop is always on screen; a phone keeps it behind «≡», and a tour does not open it for this (its list is
    // remembered on the device). The header is only explained, never tapped.
    ...(ctx.phone
      ? []
      : [
          {
            ...explain(
              'units',
              'menu.units',
              'Задачи отдела',
              'Выберите отдел в этой панели. Его задачи появятся с учётом остальных включённых условий. Подразделение и отдел — разные фильтры.',
            ),
            ifPresent: true,
          } satisfies TourStep,
        ]),
  ],
}

const tasksDoneArchive: TourDefinition = {
  id: 'tasks-done-archive',
  available: onThePage,
  steps: (ctx) => [
    ...goToSection('tasks', ctx),
    ...goToBoard(ctx),
    {
      id: 'to-filters',
      anchor: 'nav.filters',
      kind: 'go',
      title: 'Откройте «Фильтры»',
      body: 'Нажмите «Фильтры» или «Далее», чтобы открыть панель условий.',
    },
    explain(
      'show-done',
      'tasks.show-done',
      'Показать завершённые',
      'Включите «Показывать завершённые» и нажмите «Применить». ' +
        (ctx.tasksView === 'list'
          ? 'В отдельной группе внизу списка появятся доступные завершённые задачи за всё время с учётом фильтров. Их также можно показать через «Статус» «Завершена» или период «Закрыта».'
          : 'На «Канбане» появится колонка «Завершена» с доступными задачами за всё время с учётом фильтров. Для отбора по дате задайте период «Закрыта».') +
        ' Если задач не видно, проверьте быстрый фильтр «Горит» или «Просрочено».',
    ),
  ],
  fallback: {
    title: 'Где завершённые задачи',
    body: 'На «Канбане» или в «Списке» откройте «Фильтры», включите «Показывать завершённые» и нажмите «Применить». Чтобы отобрать закрытые задачи за нужные даты, задайте период «Закрыта».',
  },
}

// ---- Fields of the form that have a question of their own ----

const createCoexecutors: TourDefinition = {
  id: 'create-coexecutors',
  available: inTheForm,
  steps: (ctx) => [
    ...openForm(ctx),
    explain(
      'coexecutors',
      'create.coexecutors',
      'Соисполнители',
      'Нажмите на поле и выберите людей — можно нескольких. Соисполнители видят задачу, пишут в её обсуждении и получают уведомление, но не меняют статус. Выбрать можно только тех, кому вам разрешено ставить задачи.',
    ),
  ],
}

const createHot: TourDefinition = {
  id: 'create-hot',
  available: inTheForm,
  steps: (ctx) => [
    ...openForm(ctx),
    explain(
      'hot',
      'create.priority',
      'Приоритет «Горит»',
      'Выберите в поле «Приоритет» значение «Горит» — самое срочное. Такую задачу быстро находят кнопкой «Горит» над списком, а ответственный не может просить перенос её срока. У одного ответственного одновременно горит только одна задача.',
    ),
  ],
}

const createDocument: TourDefinition = {
  id: 'create-document',
  available: inTheForm,
  steps: (ctx) => [
    ...openForm(ctx),
    explain(
      'document',
      'create.document',
      'Нужен документ',
      'Отметьте «Нужен документ — без вложения задачу не завершить», если без файла задачу закрывать нельзя. Пока в блоке «Файлы» нет ни одного файла, её не завершить. Файл, отправленный в обсуждении, документом не считается.',
    ),
  ],
}

const createSubtasks: TourDefinition = {
  id: 'create-subtasks',
  available: inTheForm,
  steps: (ctx) => [
    ...openForm(ctx),
    explain(
      'checklist',
      'create.checklist',
      'Чек-лист',
      'Впишите пункт в «Новый пункт» и нажмите «Добавить» — так записывают шаги работы. Пункты отмечаются флажками уже в готовой задаче.',
    ),
    explain(
      'subtasks',
      'create.subtasks',
      'Подзадачи',
      `Нажмите «+ Подзадача»: у каждой свои название, ответственный и срок. Подзадачи создаются вместе с задачей, все сразу или ни одной; за раз можно добавить до ${MAX_SUBTASKS_AT_CREATE}.`,
    ),
  ],
}

export const tasksTours: readonly TourDefinition[] = [
  createTask,
  tasksMine,
  tasksAuthored,
  tasksSearch,
  tasksHotOverdue,
  tasksBoardVsList,
  tasksPlaces,
  tasksFilters,
  tasksDoneArchive,
  createCoexecutors,
  createHot,
  createDocument,
  createSubtasks,
]
