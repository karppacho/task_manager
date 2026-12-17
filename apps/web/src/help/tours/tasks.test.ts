import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { HELP_CATALOG, MAX_SUBTASKS_AT_CREATE, PRIORITY_LABELS, TASK_STATUS_LABELS } from '@task-manager/shared/model'
import { everyTourContext, fakeTourContext } from '../engine/testing'
import { anchorNames, type TourContext, type TourDefinition } from '../engine/types'
import { OUTSIDE_TASK } from './steps'
import { tasksTours } from './tasks'

const PAGE_TOURS = [
  'create-task',
  'tasks-mine',
  'tasks-authored',
  'tasks-search',
  'tasks-hot-overdue',
  'tasks-board-vs-list',
  'tasks-places',
  'tasks-filters',
  'tasks-done-archive',
]
const FORM_TOURS = ['create-coexecutors', 'create-hot', 'create-document', 'create-subtasks']

function tour(id: string): TourDefinition {
  const found = tasksTours.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`no tour ${id}`)
  return found
}
const ids = (id: string, ctx: TourContext) => tour(id).steps(ctx).map((step) => step.id)
const anchors = (id: string, ctx: TourContext) => tour(id).steps(ctx).flatMap((step) => anchorNames(step))

// A head of a department: sees «Отделы». A worker (the default of fakeTourContext) does not.
const head = (overrides: Partial<TourContext> = {}) => fakeTourContext({ placesVisible: true, ...overrides })
const onPlaces = (overrides: Partial<TourContext> = {}) => head({ tasksView: 'places', ...overrides })

describe('the tours of «Задачи» and of the form of a new task', () => {
  it('stand for the questions with a «Показать», not for the text-only ones', () => {
    expect(tasksTours.map((definition) => definition.id).sort()).toEqual([...PAGE_TOURS, ...FORM_TOURS].sort())
    const questions = new Set(HELP_CATALOG.map((item) => item.id))
    for (const definition of tasksTours) expect(questions.has(definition.id), definition.id).toBe(true)
    // Who may be assigned and what the marks mean depend on other people's data: text only.
    for (const id of ['create-assignees', 'tasks-labels']) expect(tasksTours.some((definition) => definition.id === id), id).toBe(false)
  })

  it('stay short and give every step a title, a text and a place to point at', () => {
    for (const definition of tasksTours)
      for (const ctx of everyTourContext()) {
        const steps = definition.steps(ctx)
        // The longest is the form of a new task from another section on a phone: «≡», «Задачи», «Создать задачу» and six steps.
        expect(steps.length, definition.id).toBeGreaterThan(0)
        expect(steps.length, definition.id).toBeLessThanOrEqual(9)
        for (const step of steps) {
          expect(step.title.trim(), `${definition.id}/${step.id}`).not.toBe('')
          expect(step.body.trim(), `${definition.id}/${step.id}`).not.toBe('')
          expect(step.body.length, `${definition.id}/${step.id}`).toBeLessThanOrEqual(360)
          expect(anchorNames(step).length, `${definition.id}/${step.id}`).toBeGreaterThan(0)
        }
      }
  })

  it('tap nothing but navigation: the menu, a view, the panel of «Фильтры», «Создать задачу»', () => {
    const allowed = new Set(['nav.menu', 'nav.tasks', 'nav.view-board', 'nav.view-places', 'nav.filters', 'nav.create-task'])
    for (const definition of tasksTours)
      for (const ctx of everyTourContext())
        for (const step of definition.steps(ctx).filter((candidate) => candidate.kind === 'go'))
          for (const anchor of anchorNames(step)) expect(allowed.has(anchor), `${definition.id}/${step.id}: ${anchor}`).toBe(true)
  })

  it('never tap the header of «Отделы» in the menu, and never point at a task or a chat', () => {
    for (const definition of tasksTours)
      for (const ctx of everyTourContext())
        for (const step of definition.steps(ctx)) {
          if (step.kind === 'go') for (const anchor of anchorNames(step)) expect(anchor, `${definition.id}/${step.id}`).not.toBe('menu.units')
          for (const anchor of anchorNames(step)) expect(anchor, `${definition.id}/${step.id}`).not.toMatch(/^(task|chats?)\./)
        }
  })
})

describe('when «Показать» is there', () => {
  it('is offered by the questions about the page outside an open card, and says where to start over one', () => {
    for (const id of PAGE_TOURS) {
      expect(tour(id).available?.(head()), id).toBe(true)
      expect(tour(id).available?.(head({ openTaskId: 'T-1' })), id).toBe(OUTSIDE_TASK)
    }
  })

  it('is offered by «Отделы» only to those who have the view', () => {
    expect(tour('tasks-places').available?.(fakeTourContext())).toBe(false)
    expect(tour('tasks-places').available?.(fakeTourContext({ openTaskId: 'T-1' }))).toBe(false)
    expect(tour('tasks-places').available?.(head())).toBe(true)
  })

  it('is offered in the form outside a card only: over one, the question belongs to the card’s own tour', () => {
    for (const id of FORM_TOURS) {
      expect(tour(id).available?.(fakeTourContext()), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext({ section: 'help', phone: true })), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext({ openTaskId: 'T-1' })), id).toBe(false)
    }
  })
})

describe('the way to «Задачи» and «Канбан»', () => {
  // Where the chips, «Фильтры» and the columns are: «Канбан» and «Список», not «Отделы».
  const ON_THE_BOARD = ['tasks-mine', 'tasks-authored', 'tasks-hot-overdue', 'tasks-filters', 'tasks-done-archive']
  const FROM_THE_PAGE = ['tasks-mine', 'tasks-authored', 'tasks-search', 'tasks-hot-overdue', 'tasks-board-vs-list', 'tasks-filters', 'tasks-done-archive', 'create-task', ...FORM_TOURS]

  it('starts with the menu item from another section, through «≡» on a phone, and with nothing on the page itself', () => {
    for (const id of FROM_THE_PAGE) {
      expect(ids(id, fakeTourContext({ section: 'tasks' }))[0], id).not.toBe('to-tasks')
      expect(ids(id, fakeTourContext({ section: 'help' })).slice(0, 1), id).toEqual(['to-tasks'])
      expect(ids(id, fakeTourContext({ section: 'help', phone: true })).slice(0, 2), id).toEqual(['menu', 'to-tasks'])
      expect(ids(id, fakeTourContext({ section: 'people', phone: true })).slice(0, 2), id).toEqual(['menu', 'to-tasks'])
    }
  })

  it('asks those on «Отделы» to open «Канбан» before the chips or filters', () => {
    for (const id of ON_THE_BOARD) {
      expect(ids(id, onPlaces())[0], id).toBe('to-board')
      expect(ids(id, head({ tasksView: 'board' })), id).not.toContain('to-board')
    }
    expect(tour('tasks-mine').steps(onPlaces())[0]).toMatchObject({ kind: 'go', anchor: 'nav.view-board' })
  })
})

describe('the chips', () => {
  it('«Мои задачи» and «Поставленные мной» each explain their own chip', () => {
    expect(ids('tasks-mine', fakeTourContext())).toEqual(['mine'])
    expect(anchors('tasks-mine', fakeTourContext())).toEqual(['tasks.my'])
    expect(anchors('tasks-mine', onPlaces({ section: 'help', phone: true }))).toEqual(['nav.menu', 'nav.tasks', 'nav.view-board', 'tasks.my'])
    expect(ids('tasks-authored', fakeTourContext())).toEqual(['authored'])
    expect(anchors('tasks-authored', fakeTourContext())).toEqual(['tasks.authored'])
  })

  it('«Горит» and «Просрочено» are two steps, one chip each', () => {
    expect(ids('tasks-hot-overdue', fakeTourContext())).toEqual(['hot', 'overdue'])
    expect(anchors('tasks-hot-overdue', fakeTourContext())).toEqual(['tasks.hot', 'tasks.overdue'])
    expect(ids('tasks-hot-overdue', onPlaces({ section: 'help' }))).toEqual(['to-tasks', 'to-board', 'hot', 'overdue'])
  })
})

describe('the search and the views', () => {
  it('the search has the one field of the header; on «Отделы» it says what that field looks for there', () => {
    expect(anchors('tasks-search', fakeTourContext())).toEqual(['tasks.search'])
    expect(anchors('tasks-search', onPlaces())).toEqual(['tasks.search'])
    const tasks = tour('tasks-search').steps(fakeTourContext())[0]!.body
    const places = tour('tasks-search').steps(onPlaces())[0]!.body
    expect(tasks).toContain('переписке')
    expect(tasks).toContain('искать среди завершённых за всё время')
    expect(tasks).toContain('«Показывать завершённые»')
    expect(places).toContain('офисы')
    expect(places).not.toContain('переписке')
  })

  it('the views switch is explained with the views this person has', () => {
    expect(anchors('tasks-board-vs-list', fakeTourContext())).toEqual(['tasks.views'])
    const without = tour('tasks-board-vs-list').steps(fakeTourContext())[0]!
    const withPlaces = tour('tasks-board-vs-list').steps(head())[0]!
    expect(without.title).not.toContain('Отделы')
    expect(without.body).not.toContain('«Отделы»')
    expect(withPlaces.title).toContain('Отделы')
    expect(withPlaces.body).toContain('«Отделы»')
    for (const text of [without.body, withPlaces.body]) {
      expect(text).toContain('«Канбан»')
      expect(text).toContain('«Список»')
    }
  })
})

describe('«Отделы»', () => {
  it('opens the view first unless it is on, then shows the cards and the search; no office is opened', () => {
    expect(ids('tasks-places', head())).toEqual(['to-places', 'offices', 'search'])
    expect(ids('tasks-places', onPlaces())).toEqual(['offices', 'search'])
    expect(ids('tasks-places', head({ section: 'help', phone: true }))).toEqual(['menu', 'to-tasks', 'to-places', 'offices', 'search'])
    expect(ids('tasks-places', onPlaces({ section: 'help' }))).toEqual(['to-tasks', 'offices', 'search'])
    expect(anchors('tasks-places', onPlaces())).toEqual(['tasks.offices', 'tasks.search'])
    expect(tour('tasks-places').steps(head())[0]).toMatchObject({ kind: 'go', anchor: 'nav.view-places' })
    for (const step of tour('tasks-places').steps(head()).filter((candidate) => candidate.id !== 'to-places')) expect(step.kind).toBe('explain')
  })
})

describe('«Фильтры»', () => {
  it('taps «Фильтры» to open the panel, explains it, and on a desktop explains the «Отделы» of the menu without tapping it', () => {
    const desktop = tour('tasks-filters').steps(fakeTourContext())
    expect(desktop.map((step) => step.id)).toEqual(['to-filters', 'filters', 'units'])
    expect(desktop[0]).toMatchObject({ kind: 'go', anchor: 'nav.filters' })
    expect(desktop[1]).toMatchObject({ kind: 'explain', anchor: 'tasks.filters' })
    expect(desktop[2]).toMatchObject({ kind: 'explain', anchor: 'menu.units', ifPresent: true })
    // A phone keeps the menu behind «≡»: no tour opens it for this (its list is remembered on the device).
    expect(ids('tasks-filters', fakeTourContext({ phone: true }))).toEqual(['to-filters', 'filters'])
    expect(anchors('tasks-filters', fakeTourContext({ phone: true }))).not.toContain('menu.units')
  })
})

describe('the finished tasks', () => {
  it('opens the filters in both task views and reaches the board first from «Отделы»', () => {
    for (const tasksView of ['board', 'list'] as const) {
      expect(ids('tasks-done-archive', fakeTourContext({ tasksView }))).toEqual(['to-filters', 'show-done'])
      expect(anchors('tasks-done-archive', fakeTourContext({ tasksView }))).toEqual(['nav.filters', 'tasks.show-done'])
    }
    expect(ids('tasks-done-archive', onPlaces())).toEqual(['to-board', 'to-filters', 'show-done'])
  })

  it('explains how completed tasks appear after applying the filter in each view', () => {
    const archive = tour('tasks-done-archive')
    const list = archive.steps(fakeTourContext({ tasksView: 'list' })).at(-1)!.body
    const board = archive.steps(fakeTourContext({ tasksView: 'board' })).at(-1)!.body
    const places = archive.steps(onPlaces()).at(-1)!.body
    for (const text of [list, board, places]) {
      expect(text).toContain('«Показывать завершённые»')
      expect(text).toContain('«Применить»')
      expect(text).toContain('за всё время с учётом фильтров')
      expect(text).toContain('«Закрыта»')
      expect(text).not.toMatch(/30 дней|Показать ещё/)
    }
    expect(list).toContain('отдельной группе внизу')
    expect(list).toContain('«Статус» «Завершена»')
    expect(board).toContain('появится колонка «Завершена»')
    expect(places).toEqual(board)
    for (const label of ['«Фильтры»', '«Показывать завершённые»', '«Применить»', '«Закрыта»']) {
      expect(archive.fallback?.body).toContain(label)
    }
    for (const ctx of [head(), fakeTourContext()]) {
      const text = tour('tasks-board-vs-list').steps(ctx)[0]!.body
      expect(text).toContain('«Ожидает принятия», «В работе» и «На проверке»')
      expect(text).toContain('«Показывать завершённые»')
    }
  })

  it('opens the filters before highlighting the toggle regardless of where the tour starts', () => {
    for (const section of ['tasks', 'help'] as const) {
      for (const tasksView of ['board', 'list', 'places'] as const) {
        const steps = tour('tasks-done-archive').steps(head({ tasksView, section, phone: true }))
        expect(steps.at(-2)).toMatchObject({ kind: 'go', anchor: 'nav.filters' })
        expect(steps.at(-1)).toMatchObject({ kind: 'explain', anchor: 'tasks.show-done' })
      }
    }
  })
})

describe('the form of a new task', () => {
  const FORM = readFileSync(new URL('../../components/TaskForm.tsx', import.meta.url), 'utf8')
  /** The `create.*` names in the order the form draws them. */
  const inForm = [...FORM.matchAll(/data-help="(create\.[^"]+)"/g)].map((match) => match[1]!)
  const steps = tour('create-task').steps(fakeTourContext())

  it('opens with «Создать задачу» (the person taps it, or «Далее» does), then explains six places in the order of the form', () => {
    expect(steps.map((step) => step.id)).toEqual(['to-create', 'title', 'description', 'assignees', 'priority', 'due', 'submit'])
    expect(steps[0]).toMatchObject({ kind: 'go', anchor: 'nav.create-task' })
    for (const step of steps.slice(1)) expect(step.kind, step.id).toBe('explain')
    // «Приоритет» stands before «Срок» in the form, though the specification lists them the other way.
    const places = steps.slice(1).map((step) => inForm.indexOf(anchorNames(step)[0]!))
    expect(places.every((place) => place >= 0)).toBe(true)
    expect(places).toEqual([...places].sort((a, b) => a - b))
  })

  it('goes to «Задачи» first, the same way as the others', () => {
    expect(ids('create-task', fakeTourContext({ section: 'help' })).slice(0, 2)).toEqual(['to-tasks', 'to-create'])
    expect(ids('create-task', fakeTourContext({ section: 'help', phone: true })).slice(0, 3)).toEqual(['menu', 'to-tasks', 'to-create'])
    expect(ids('create-task', onPlaces())[0]).toBe('to-create')
  })

  it('says on its last step, and on that one only, that nothing is sent', () => {
    const last = steps.at(-1)!
    expect(last.body).toContain('Сейчас обучение только показывает поля. Ничего не отправлено.')
    expect(last.body).toContain('«Создать задачу»')
    // Only the last one speaks of it.
    for (const step of steps.slice(0, -1)) expect(step.body).not.toContain('Ничего не отправлено')
  })

  it('has the field tours: each opens the form, then explains its field', () => {
    expect(anchors('create-coexecutors', fakeTourContext())).toEqual(['nav.create-task', 'create.coexecutors'])
    expect(anchors('create-hot', fakeTourContext())).toEqual(['nav.create-task', 'create.priority'])
    expect(anchors('create-document', fakeTourContext())).toEqual(['nav.create-task', 'create.document'])
    expect(anchors('create-subtasks', fakeTourContext())).toEqual(['nav.create-task', 'create.checklist', 'create.subtasks'])
    expect(anchors('create-hot', fakeTourContext({ section: 'help', phone: true }))).toEqual(['nav.menu', 'nav.tasks', 'nav.create-task', 'create.priority'])
    for (const id of FORM_TOURS) for (const step of tour(id).steps(fakeTourContext()).slice(1)) expect(step.kind, `${id}/${step.id}`).toBe('explain')
  })

  it('says how many subtasks fit at once as the form allows', () => {
    const subtasks = tour('create-subtasks').steps(fakeTourContext()).find((step) => step.id === 'subtasks')!
    expect(subtasks.body).toContain(String(MAX_SUBTASKS_AT_CREATE))
  })
})

describe('the texts follow the screens', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  // Everything a person can read in the parts of the app the tours point at, and the labels the model gives statuses and priorities.
  const SCREEN = [
    '../../components/TasksPage.tsx',
    '../../components/TaskPanel.tsx',
    '../../structure/DivisionFields.tsx',
    '../../components/ListView.tsx',
    '../../components/BoardView.tsx',
    '../../components/MoreFinished.tsx',
    '../../components/TaskForm.tsx',
    '../../components/ChecklistEditor.tsx',
    '../../components/SubtaskRows.tsx',
    '../../components/TaskParts.tsx',
    '../../attachments/Attachments.tsx',
    '../../offices/OfficeTeam.tsx',
    '../../offices/PlacesTab.tsx',
    '../../components/Sidebar.tsx',
  ]
    .map(read)
    .concat(Object.values(TASK_STATUS_LABELS), Object.values(PRIORITY_LABELS))
    .join('\n')
  // Not names on a screen: the example of the specification, the tour's own «Далее», and a name in another case («на «Канбане»»,
  // «в «Списке»», «Фильтров»).
  const NOT_LABELS = new Set(['Проверить макеты перед публикацией', 'Далее', 'Канбане', 'Списке', 'Фильтров'])

  it('quote only names that stand on the screens', () => {
    const texts = new Set<string>()
    for (const definition of tasksTours) {
      for (const ctx of everyTourContext()) for (const step of definition.steps(ctx)) [step.title, step.body].forEach((text) => texts.add(text))
      if (definition.fallback) [definition.fallback.title, definition.fallback.body].forEach((text) => texts.add(text))
    }
    const unknown = new Set<string>()
    for (const text of texts) for (const match of text.matchAll(/«([^»]+)»/g)) if (!NOT_LABELS.has(match[1]!) && !SCREEN.includes(match[1]!)) unknown.add(match[1]!)
    expect([...unknown]).toEqual([])
  })
})
