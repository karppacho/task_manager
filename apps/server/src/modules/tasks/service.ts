import { randomUUID } from 'node:crypto'
import {
  allowedActions,
  responsibleIdsOf,
  visibleAuthorId,
  buildOrg,
  moscowParts,
  isOverdue,
  normalizeSearch,
  PING_COOLDOWN_MINUTES,
  canAssign,
  canReviewTask,
  canCreateSubtask,
  canSee,
  canSeeThroughParticipation,
  isScopeOnlyTaskReader,
  canManageObservers,
  checkDecline,
  checkHotLimit,
  checkTransition,
  DEFAULT_PRIORITY,
  hasRight,
  rightsOf,
  sameTaskVisibilityScope,
  belongsToDivision,
  taskMatchesDivision,
  TaskResultComment,
  ReviewTaskResultInput,
  type AddTaskResponsiblesInput,
  type Actor,
  type AllowedActions,
  type ChecklistItemDto,
  type ChecklistItemInput,
  type ChecklistItemPatch,
  type CoexecutorsInput,
  type ObserversInput,
  type CreateTaskInput,
  type DailyReportOwnItemInput,
  type DeclineTaskInput,
  type DecideHotRequestInput,
  type HotRequestDto,
  type HotRequestInput,
  type DecideDueRequestInput,
  type DueChangeRequestInput,
  type DueRequestDto,
  type NewSubtaskInput,
  type Org,
  type PolicyErrorCode,
  type RemoveTaskResponsiblesInput,
  type ReplaceTaskResponsibleInput,
  type SubtaskRefDto,
  type Task,
  type TaskArchivePage,
  type TaskArchiveQuery,
  type TaskHistoryQuery,
  type TaskHistoryPage,
  type TaskDetailsDto,
  type TaskEventDto,
  type TaskSearchQuery,
  type TaskSearchResponse,
  type TasksByIdsInput,
  type TasksResponse,
  type TransitionInput,
  type UpdateTaskInput,
  type VisibilityContext,
  type WorkspaceDto,
} from '@task-manager/shared/model'
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { Db } from '../../db/client'
import { checklistItems, dueChangeRequests, hotRequests, messages, taskCoexecutors, taskObservers, taskEvents, tasks, type NewTask } from '../../db/schema'
import { ApiHttpError, apiError } from '../../http/errors'
import { connectedViewers, publishTaskChanged, type TaskBefore } from '../chats/service'
import type { Notifier } from '../notifications/dispatcher'
import { hotDecisionText, hotRequestText, pingText } from '../notifications/format'
import { insertNotifications, type NotificationDraft } from '../notifications/service'
import { taskTeam, saveTaskTeam } from './team'
import { currentAwards } from '../rating/awards'
import { ratingManagerIds } from '../rating/calc'
import { loadBriefWorkloads } from '../pulse/workload'
import { loadDirectory, loadOrg, projectDirectory } from '../org/org'
import { lockStructure } from '../org/locks'
import { loadActors } from '../rights/actor'
import { currentActor } from '../admin/guards'
import { taskDivisionHistoryValue, validateTaskDivision } from '../structure/guards'
import { EventLog } from './events'
import { historyPage } from './history'
import { publishAttentionChanged } from './attention'
import { publishRemindersChanged } from '../task-reminders/lifecycle'
import { eventForObserver, relatedTaskIds } from './observer-projection'
import {
  cancelHotRequest,
  closeStaleHotRequests,
  findHotRequest,
  loadHotRequestTasks,
  pendingHotRequestDtos,
  staleReason,
  toHotRequestDto,
} from './hot-requests'
import { toChecklistItemDto, toDueRequestDto, toEventDto, toHhmm } from './mapping'
import {
  contextFrom,
  findChecklistItem,
  findDueRequest,
  findPendingDueRequest,
  findUser,
  fullNames,
  isUuid,
  loadBareTasks,
  loadChecklist,
  loadEvents,
  loadFamily,
  loadTasks,
  currentReturnReason,
  activeDeclinerId,
  latestSubmission,
  lockOpenSubtasks,
  lockTask,
  lockTaskFamily,
  nextChecklistSort,
  keepVisible,
  openHotTaskIds,
  participantsKey,
  participantsOf,
  taskForViewer,
  visibleTo,
  withCounters,
  type Conn,
} from './repository'
import { archivePage, keepWindow, tasksByIds, windowFamilies } from './archive'

interface TaskView {
  task: Task
  parent: Task | undefined
  subtasks: Task[]
  /** The task, its parent and its subtasks as read: the live event compares who takes part in them before and after a change. */
  family: Task[]
  ctx: VisibilityContext
}

/** What a unique violation of the hot index should report (set before the write); and what the write did to other tasks. */
interface HotGuard {
  responsibleId?: string
  taskId?: string
  /** Hot tasks that were dropped to «Высокий» to make room (claimHotSlot): no one asked for it on their card, so run() tells the viewers. */
  lowered: Pick<Task, 'id' | 'title'>[]
}

interface Mutation {
  tx: Conn
  view: TaskView
  allowed: AllowedActions
  log: EventLog
  guard: HotGuard
}

interface ResponsibleUpdate {
  removeIds?: readonly string[]
  replacement?: Pick<ReplaceTaskResponsibleInput, 'fromResponsibleId' | 'toResponsibleId'>
  replaceHotTaskId?: string
}

export interface UpdateOptions {
  /** ISO time of the task's last change as the caller saw it; another value means the task changed since (409). */
  expectedUpdatedAt?: string
}

/** What createWithSubtasks made: the task as it is after its subtasks, and the subtasks in the order given. */
export interface CreatedTasks {
  task: Task
  subtasks: Task[]
  replacedHotTitle?: string
}

const notFound = (message = 'Задача не найдена') => apiError(404, 'not_found', { message })
const forbidden = (message = 'Недостаточно прав для этого действия') => apiError(403, 'forbidden', { message })
const invalid = (message: string) => apiError(400, 'validation', { message })
const HIDDEN_TASK_TITLE = 'Недоступная задача'
const referencesHotTask = ({ type }: TaskEventDto) =>
  type === 'task_updated' || type === 'hot_requested' || type === 'hot_request_decided'

const SEARCH_LIMIT = 200
const SEARCH_WORDS = 8

/** The index (pg_trgm) finds a word by trigrams: three letters or digits in a row. A shorter one it cannot look up. */
const hasTrigrams = (word: string) => /[\p{L}\p{N}]{3}/u.test(word)

/**
 * The tasks whose live messages have every word of `words` (search form: normalizeSearch), each word possibly in a different message.
 *
 * The WHERE keeps the messages that have any of the words that have trigrams, the HAVING demands every word: a message with none of
 * those words cannot make one of them true, so the answer is the same as with no WHERE on the words. That WHERE is what the index
 * messages_task_search_idx (migration 0014) answers, so the text and both conditions are spelled exactly as there, or the planner
 * leaves the index alone. A word without trigrams («на», «ТЗ», «15%») cannot be in the WHERE: with one there the index is read to the
 * end, slower than the table. It is asked of the whole chat of each task that is left, in the HAVING. With no word that has trigrams
 * the query reads the table, as before the index.
 */
export function taskIdsWithWords(db: Db, words: string[]) {
  // Escape the LIKE wildcards; backslash is the default escape character. «ё» is «е» on both sides.
  const pattern = (word: string) => `%${word.replace(/[\\%_]/g, '\\$&')}%`
  const has = (word: string) => sql`replace(lower(${messages.body}), 'ё', 'е') LIKE ${pattern(word)}`
  const indexed = words.filter(hasTrigrams)
  const inChat = (word: string) =>
    sql`exists (select 1 from messages as m where m.task_id = ${messages.taskId} and m.deleted_at is null and replace(lower(m.body), 'ё', 'е') like ${pattern(word)})`
  return db
    .select({ taskId: messages.taskId })
    .from(messages)
    .where(and(isNotNull(messages.taskId), isNull(messages.deletedAt), or(...indexed.map(has))))
    .groupBy(messages.taskId)
    .having(and(...words.map((word) => (indexed.length === 0 || hasTrigrams(word) ? sql`bool_or(${has(word)})` : inChat(word)))))
}

const HOT_LIMIT_MESSAGE = 'У ответственного уже есть горящая задача'
// «Горит»: the author, the owner, and those with right 9 («Ставить «Горит»…») or right 11 (as the owner), on tasks they see.
const HOT_SET_MESSAGE = '«Горит» ставит постановщик задачи, собственник или сотрудник с правом на «Горит»'
const HOT_UNSET_MESSAGE = '«Горит» снимает постановщик задачи, собственник или сотрудник с правом на «Горит»'
const replaceHotMessage = (title?: string) =>
  title
    ? `С задачи «${title}» флаг может снять её постановщик, собственник или сотрудник с правом на «Горит»`
    : 'Снять флаг «Горит» с другой задачи может её постановщик, собственник или сотрудник с правом на «Горит»'
const HOT_ANSWER_MESSAGE = 'Отвечает постановщик горящей задачи, собственник или сотрудник с правом менять чужие задачи'
const ASSIGN_MESSAGE = 'Задачу можно поставить себе или сотруднику своего уровня и ниже'
const DUE_PENDING_MESSAGE = 'Запрос на перенос срока уже ждёт решения'
const STALE_TASK_MESSAGE = 'Задачу уже изменили: прочитайте её заново'
const TASK_LOCK_OPTIONS = { noWait: true } as const
const CONTENTION_BACKOFF_MS = [10, 20, 30, 40, 50, 60, 70] as const
const POLICY_MESSAGES: Record<PolicyErrorCode, string> = {
  forbidden: 'Недостаточно прав для этого действия',
  invalid_transition: 'Такой переход статуса невозможен',
  comment_required: 'Нужен комментарий',
  document_required: 'Сначала приложите документ',
  result_required: 'Опишите результат: не менее 10 символов без пробелов по краям',
  subtasks_open: 'Сначала завершите или отмените все подзадачи, включая проверку их результатов',
  subtask_document_required: 'Нельзя завершить задачу вместе с подзадачами: у некоторых обязателен документ, а файлов нет',
  subtask_result_required: 'Сначала сдайте результат каждой подзадачи, для которой он обязателен',
}

/** SQLSTATE 23505 constraint name; drizzle wraps the pg error in `cause`. */
function uniqueViolation(error: unknown): string | undefined {
  const e = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } }
  const pg = e.cause?.code ? e.cause : e
  return pg.code === '23505' ? pg.constraint : undefined
}

/** Ticks every open checklist item of the tasks; how many were ticked, by task. */
async function tickChecklists(tx: Conn, taskIds: string[]): Promise<Map<string, number>> {
  const rows = await tx
    .update(checklistItems)
    .set({ done: true })
    .where(and(inArray(checklistItems.taskId, taskIds), eq(checklistItems.done, false)))
    .returning({ taskId: checklistItems.taskId })
  const counts = new Map<string, number>()
  for (const { taskId } of rows) counts.set(taskId, (counts.get(taskId) ?? 0) + 1)
  return counts
}

function need(allowed: AllowedActions, action: keyof AllowedActions, message?: string): void {
  if (!allowed[action]) throw forbidden(message)
}

/** Checklist items are changed by whoever may edit the task or drive it (author, owner, responsible). */
const canEditChecklist = (allowed: AllowedActions) => allowed.edit || allowed.manageCoexecutors

const dueOf = (task: { dueDate: string; dueTime: string | null }) => ({ dueDate: task.dueDate, dueTime: task.dueTime })

/** A row of the subtasks made with a task as a task of its own: «Средний», no coexecutors, no required document. */
const subtaskInput = (row: NewSubtaskInput, parentId: string): CreateTaskInput => ({
  title: row.title,
  description: '',
  responsibleId: row.responsibleId,
  responsibleIds: row.responsibleIds, visibility: row.visibility, audienceOfficeIds: row.audienceOfficeIds, audienceUnitIds: row.audienceUnitIds,
  coexecutorIds: [],
  priority: DEFAULT_PRIORITY,
  dueDate: row.dueDate,
  dueTime: row.dueTime,
  requiresDocument: false,
  requireResultComment: row.requireResultComment,
  parentId,
  checklist: row.checklist,
  divisionScope: row.divisionScope,
  divisionId: row.divisionId,
})

/** The refusal of row `index` (from 0) as the same refusal that names the row: «Подзадача 2: …». */
function inRow(error: unknown, index: number): unknown {
  if (!(error instanceof ApiHttpError) || error.body.message === undefined) return error
  const { error: code, ...rest } = error.body
  return apiError(error.status, code, { ...rest, message: `Подзадача ${index + 1}: ${error.body.message}` })
}

/** `expected` (any ISO spelling) is the same instant as the task's `updatedAt`; text that is no date never matches. */
function sameInstant(expected: string, updatedAt: string): boolean {
  const time = Date.parse(expected)
  return !Number.isNaN(time) && new Date(time).toISOString() === updatedAt
}

export class TaskService {
  constructor(
    private readonly db: Db,
    private readonly notifier?: Notifier,
  ) {}

  // ---------- reads ----------

  /**
   * The directory, the viewer and their tasks. With `doneSince` (the web's GET /api/workspace, «Долг» 16) the list is a window: the
   * open tasks and those done since then, see keepWindow; without it every visible task, as the AI assistants (MCP) read it.
   */
  async workspace(actor: Actor, doneSince?: Date): Promise<WorkspaceDto> {
    return this.db.transaction(async tx => {
      const viewer = (await loadActors(tx, [actor.id])).get(actor.id)
      if (!viewer) throw apiError(401, 'unauthorized')
      const directory = await loadDirectory(tx)
      const org = buildOrg(directory.users)
      const projected = projectDirectory(directory, viewer.id, org)
      const found = projected.users.find(user => user.id === viewer.id)
      if (!found) throw apiError(401, 'unauthorized')

      const now = new Date()
      const visible = await this.visibleTasks(tx, viewer, org, doneSince)
      const activeIds = directory.users.filter(user => !user.disabled).map(user => user.id)
      const briefWorkloads = await loadBriefWorkloads(tx, activeIds, now)
      const weeklyAwards = await currentAwards(tx, viewer.id, now, org)
      const me = {
        ...found, rights: [...viewer.rights],
        ...(viewer.taskVisibilityScope ? { taskVisibilityScope: viewer.taskVisibilityScope } : {}),
      }
      return { ...projected, me, tasks: visible, briefWorkloads, weeklyAwards, ...(doneSince ? { doneSince: doneSince.toISOString() } : {}) }
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  /** Visible tasks whose chat (not deleted messages) has every word of the query; at most SEARCH_LIMIT ids. */
  async search(actor: Actor, query: TaskSearchQuery): Promise<TaskSearchResponse> {
    const { q } = query
    const words = [...new Set(normalizeSearch(q).split(/\s+/).filter(Boolean))].slice(0, SEARCH_WORDS)
    if (words.length === 0) return { taskIds: [] }
    // One query for all the words (each may sit in a different message), side by side with the visibility check.
    const [visible, rows] = await Promise.all([
      loadOrg(this.db).then((org) => this.seenTasks(this.db, actor, org)),
      taskIdsWithWords(this.db, words),
    ])
    const people = query.employeeDivisionId ? (await loadDirectory(this.db)).users : []
    const seen = new Set(visible.filter((task) => taskMatchesDivision(task, query.taskDivisionId ?? null, query.includeCompany, query.taskDivisionScope) &&
      (!query.employeeDivisionId || people.some((person) => responsibleIdsOf(task).includes(person.id) && belongsToDivision(person, query.employeeDivisionId!)))).map((task) => task.id))
    return { taskIds: rows.map((row) => row.taskId!).filter((id) => seen.has(id)).slice(0, SEARCH_LIMIT) }
  }

  /**
   * The tasks the viewer sees as the first, light phase of loading has them: the counters are zero (see withCounters). With
   * `doneSince` only those of the families that the window may keep are read at all (windowFamilies); keepWindow then decides.
   */
  private async seenTasks(conn: Conn, actor: Actor, org: Org, doneSince?: Date): Promise<Task[]> {
    // Right 5 (the owner and administrators hold it): the same test canSee makes, so the filter below and canSee agree.
    const seesAll = hasRight(actor, 'see_all_tasks')
    const coarse = seesAll ? undefined : visibleTo(conn, org, actor)
    const window = doneSince ? windowFamilies(conn, doneSince) : undefined
    const candidates = await loadBareTasks(conn, coarse && window ? and(coarse, window) : (coarse ?? window))
    return keepVisible(actor, candidates, org, false)
  }

  /** Visible tasks (those of the window only, with `doneSince`) with their counters, which are read for the tasks that are left. */
  private async visibleTasks(conn: Conn, actor: Actor, org: Org, doneSince?: Date): Promise<Task[]> {
    const seen = await this.seenTasks(conn, actor, org, doneSince)
    return keepVisible(actor, await withCounters(conn, doneSince ? keepWindow(seen, doneSince) : seen), org)
  }

  /** Tasks the list has not got («Долг» 16): an old one from a link, a match of the chat search — each with its family. */
  async byIds(actor: Actor, { ids }: TasksByIdsInput): Promise<TasksResponse> {
    return { tasks: await tasksByIds(this.db, actor, await loadOrg(this.db), ids) }
  }

  /** Cursor adapters must project their history pages through the same task policy as details. */
  async projectHistory(actor: Actor, taskId: string, events: TaskEventDto[], conn: Conn = this.db): Promise<TaskEventDto[]> {
    const view = await this.view(conn, actor, taskId)
    return this.historyForViewer(conn, actor, view, events)
  }

  private async historyForViewer(conn: Conn, actor: Actor, view: TaskView, events: TaskEventDto[], visibleIds?: ReadonlySet<string>): Promise<TaskEventDto[]> {
    const observationOnly = view.task.visibility === 'private' || view.task.visibility === 'open' || !canSeeThroughParticipation(actor, view.task, view.ctx)
    // Participation in this task does not grant access to the other side of a hot request or replacement.
    const ids = events.filter(event => observationOnly || referencesHotTask(event)).flatMap(relatedTaskIds)
    const visible = visibleIds ?? new Set([view.task.id, ...(ids.length > 0 ? (await tasksByIds(conn, actor, view.ctx.org, ids)).map((task) => task.id) : [])])
    return events.map(original => {
      const event = observationOnly || referencesHotTask(original) ? eventForObserver(original, visible) : original
      const authorId = visibleAuthorId(view.task, actor.id, view.ctx.org)
      if (authorId === view.task.authorId) return event
      const payload = { ...event.payload }
      for (const key of ['requestedBy', 'decidedBy']) if (payload[key] === view.task.authorId) payload[key] = authorId
      return { ...event, actorId: event.actorId === view.task.authorId ? authorId : event.actorId, payload }
    })
  }

  /** A page of done top-level tasks past the window of the list («Показать ещё», search and filters over old tasks). */
  async archive(actor: Actor, query: TaskArchiveQuery): Promise<TaskArchivePage> {
    return archivePage(this.db, actor, await loadOrg(this.db), query)
  }

  async history(actor: Actor, query: TaskHistoryQuery): Promise<TaskHistoryPage> {
    return this.db.transaction(async (tx) => {
      const viewer = await currentActor(tx, actor)
      return historyPage(tx, viewer, await loadOrg(tx), query)
    }, { isolationLevel: 'repeatable read' })
  }

  async details(actor: Actor, taskId: string): Promise<TaskDetailsDto> {
    if (!isUuid(taskId)) throw notFound()
    // The result text and the decision token must describe the same submission, even across return/resubmit.
    return this.db.transaction(async (tx) => this.buildDetails(tx, actor, await this.view(tx, actor, taskId)),
      { isolationLevel: 'repeatable read', accessMode: 'read only' })
  }

  // ---------- tasks ----------

  async create(actor: Actor, input: CreateTaskInput): Promise<Task> {
    return (await this.createWithSubtasks(actor, input)).task
  }

  /** The report and its normal task changes commit together, before announcing any live events. */
  async saveWithDailyReportTasks<T>(
    actor: Actor,
    save: (tx: Conn, ownTasks: {
      create: (item: DailyReportOwnItemInput) => Promise<string>
      change: (taskId: string, patch: Pick<UpdateTaskInput, 'title' | 'dueDate'>, complete: boolean) => Promise<void>
    }) => Promise<T>,
  ): Promise<T> {
    let changes = new Map<string, { parentId: string | null; before?: TaskBefore }>()
    const result = await this.run(actor, async (tx, guard, log) => {
      // These announcements must describe only the attempt that committed.
      changes = new Map()
      const mutationFor = async (taskId: string): Promise<Mutation> => {
        await lockTaskFamily(tx, taskId, TASK_LOCK_OPTIONS)
        const view = await this.view(tx, actor, taskId, 'write')
        const { task } = view
        if (task.authorId !== actor.id || task.responsibleId !== actor.id || responsibleIdsOf(task).length !== 1) {
          throw apiError(409, 'conflict', { message: 'У задачи из отчёта изменился ответственный' })
        }
        return { tx, view, guard, log, allowed: allowedActions(actor, task, view.ctx) }
      }
      return save(tx, {
        create: async item => {
          const taskId = await this.insertTask(tx, actor, await loadOrg(tx), {
            title: item.title,
            description: '',
            responsibleId: actor.id,
            coexecutorIds: [],
            dueDate: item.dueDate,
            priority: DEFAULT_PRIORITY,
            requiresDocument: false,
            visibility: 'private',
          }, log, guard)
          const mutation = await mutationFor(taskId)
          const to = item.status === 'completed' ? 'done' : 'in_progress'
          await this.applyTransition(actor, { to }, undefined, mutation)
          changes.set(taskId, { parentId: null })
          return taskId
        },
        change: async (taskId, patch, complete) => {
          let mutation = await mutationFor(taskId)
          const { task, ctx, family } = mutation.view
          const before = { viewers: connectedViewers(task, ctx), participants: participantsKey(family) }
          if (Object.keys(patch).length) {
            await this.applyUpdate(actor, patch, {}, mutation)
            if (complete) mutation = await mutationFor(taskId)
          }
          if (complete && mutation.view.task.cancelled) {
            throw apiError(409, 'conflict', { message: 'Эта задача из отчёта была отменена' })
          }
          if (complete && mutation.view.task.status !== 'done') {
            await this.applyTransition(actor, { to: 'done' }, undefined, mutation)
          }
          changes.set(taskId, { parentId: task.parentId, before })
        },
      })
    })
    for (const [id, { parentId, before }] of changes) await this.announce(id, parentId, before)
    return result
  }

  /**
   * The task and the subtasks of `input.subtasks` (in this order) in one transaction: a refused row leaves nothing
   * behind, the task included, and its error says which row it was («Подзадача 2: …»). A row goes through the same
   * checks as a subtask added to the task later by its author.
   */
  async createWithSubtasks(actor: Actor, input: CreateTaskInput): Promise<CreatedTasks> {
    const rows = input.subtasks ?? []
    if (input.parentId !== undefined && rows.length > 0) throw invalid('У подзадачи не бывает своих подзадач')
    const created = await this.run(actor, async (tx, guard, log) => {
      const org = await loadOrg(tx)
      const taskId = await this.insertTask(tx, actor, org, input, log, guard)
      const subtaskIds: string[] = []
      for (const [index, row] of rows.entries()) {
        try {
          subtaskIds.push(await this.insertTask(tx, actor, org, subtaskInput(row, taskId), log, guard))
        } catch (error) {
          throw inRow(error, index)
        }
      }
      // Read when all of them are in, so the task counts its subtasks.
      const made = new Map((await loadTasks(tx, inArray(tasks.id, [taskId, ...subtaskIds]))).map((task) => [task.id, task]))
      return { task: made.get(taskId)!, subtasks: subtaskIds.map((id) => made.get(id)!), replacedHotTitle: guard.lowered[0]?.title }
    })
    if (created.task.parentId === null) {
      await this.announce(created.task.id, null)
    } else {
      // A new subtask is a new participant of its parent's family: who sees the parent and its subtasks has changed. Everyone who
      // saw the family before sees it now, so those who see the parent now are told, and the parent's own event is not needed.
      await this.tell(created.task.parentId, { viewers: [], resync: true })
    }
    for (const subtask of created.subtasks) await this.announce(subtask.id, null)
    return created
  }

  /** Writes one task (a subtask when `input.parentId` is set) with its coexecutors, checklist and history; its id. */
  private async insertTask(tx: Conn, actor: Actor, org: Org, input: CreateTaskInput, log: EventLog, guard: HotGuard): Promise<string> {
    const context = await validateTaskDivision(tx, { divisionScope: input.divisionScope ?? 'unspecified', divisionId: input.divisionId ?? null })
    const responsible = await findUser(tx, input.responsibleId)
    if (!responsible || responsible.disabledAt) throw invalid('Ответственный не найден')

    let parent: Task | undefined
    if (input.parentId !== undefined) {
      if (!isUuid(input.parentId)) throw notFound()
      await lockTask(tx, input.parentId, TASK_LOCK_OPTIONS)
      parent = (await this.view(tx, actor, input.parentId, 'write')).task
      if (parent.parentId !== null) throw invalid('Подзадачи бывают только одного уровня')
      if (parent.status === 'done' || parent.status === 'review') throw invalid('Задача завершена или на проверке: сначала верните её в работу')
      if (!canCreateSubtask(actor, parent, responsible.id, org)) throw forbidden(ASSIGN_MESSAGE)
    } else if (!canAssign(actor, responsible.id, org)) {
      throw forbidden(ASSIGN_MESSAGE)
    }

    const visibility = input.visibility ?? (parent && parent.visibility !== 'legacy' && parent.visibility !== undefined ? 'private' : 'legacy')
    const team = taskTeam(responsible.id, { ...input, visibility }, actor.id, org, { allowMultipleOutsideOpen: true })
    // The primary (and access to the parent) was checked above. Never trust a client's filtered list.
    if (team.responsibleIds.slice(1).some(id => !canAssign(actor, id, org))) throw forbidden(ASSIGN_MESSAGE)
    const coexecutorIds = checkCoexecutors(actor, org, input.coexecutorIds, team.responsibleIds, [])
    const draft: Task = {
      id: randomUUID(),
      parentId: parent?.id ?? null,
      title: input.title,
      description: input.description,
      authorId: actor.id,
      ...team,
      ...context,
      coexecutorIds,
      observerIds: [],
      status: 'new',
      priority: input.priority,
      dueDate: input.dueDate,
      dueTime: input.dueTime ?? null,
      startDate: input.startDate ?? null,
      requiresDocument: input.requiresDocument,
      requireResultComment: input.requireResultComment ?? false,
      resultComment: null,
      lastSubmittedAt: null,
      cancelled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
      seenAt: null,
      startedAt: null,
      declinedAt: null,
      declineComment: null,
      attachmentCount: 0,
      checklist: { done: 0, total: 0 },
      subtasks: { done: 0, total: 0 },
      commentCount: 0,
    }
    if (draft.priority === 'hot') {
      need(allowedActions(actor, draft, { org }), 'setHot', HOT_SET_MESSAGE)
      // The old task's replacement event needs the new ID before its INSERT can claim the hot slot.
      if (team.responsibleIds.length > 1) {
        // The existing open-task web form still confirms by flag. MCP sends the specific ID.
        const confirmed = input.replaceHot ? input.replaceHotTaskId ?? (visibility === 'open' ? true : undefined) : undefined
        guard.responsibleId = draft.responsibleId
        guard.taskId = draft.id
        await this.claimConfirmedHotSlots(tx, actor, log, guard, team.responsibleIds, draft, confirmed)
      } else {
        await this.claimTeamSlots(tx, actor, log, guard, team.responsibleIds, draft.id, input.replaceHot === true, draft.title)
      }
    }

    if (isOverdue(draft, new Date())) throw invalid('Срок выполнения уже прошёл по московскому времени')
    const [row] = await tx
      .insert(tasks)
      .values({
        id: draft.id,
        parentId: draft.parentId,
        title: draft.title,
        description: draft.description,
        authorId: draft.authorId,
        responsibleId: draft.responsibleId,
        visibility: team.visibility,
        divisionScope: draft.divisionScope,
        divisionId: draft.divisionId,
        priority: draft.priority,
        dueDate: draft.dueDate,
        dueTime: draft.dueTime,
        startDate: draft.startDate,
        requiresDocument: draft.requiresDocument,
        requireResultComment: draft.requireResultComment,
        // Not now(), the start of the transaction: tasks made together keep the order they were made in.
        createdAt: sql`clock_timestamp()`,
      })
      .returning({ id: tasks.id })
    const task = { id: row!.id, title: draft.title }
    await saveTaskTeam(tx, task.id, team)
    if (coexecutorIds.length > 0) {
      await tx.insert(taskCoexecutors).values(coexecutorIds.map((userId) => ({ taskId: task.id, userId })))
    }

    // The first checklist items: sort 1, 2, … like nextChecklistSort on an empty list. The history keeps just
    // task_created (one event per item would bury it), and nobody is notified about items.
    if (input.checklist && input.checklist.length > 0) {
      await tx.insert(checklistItems).values(input.checklist.map((text, i) => ({ taskId: task.id, text, sort: i + 1 })))
    }

    await log.record(task, 'task_created', {
      parentId: draft.parentId,
      responsibleId: draft.responsibleId,
      coexecutorIds,
      priority: draft.priority,
      divisionScope: draft.divisionScope,
      divisionId: draft.divisionId,
      ...(draft.requireResultComment ? { requireResultComment: true } : {}),
      ...dueOf(draft),
    })
    if (draft.priority === 'hot') await log.record(task, 'hot_set', { from: null })
    return task.id
  }

  /**
   * `options.expectedUpdatedAt`: the `updatedAt` the caller last read. Checked under the
   * task lock, so a change made in between is a 409 instead of being overwritten.
   */
  async update(actor: Actor, taskId: string, input: UpdateTaskInput, options: UpdateOptions = {}): Promise<Task> {
    return this.mutate(actor, taskId, mutation => this.applyUpdate(actor, input, options, mutation), undefined, true)
  }

  async addResponsibles(actor: Actor, taskId: string, input: AddTaskResponsiblesInput): Promise<Task> {
    const result = await this.mutate(actor, taskId, async (mutation) => {
      const { view, allowed } = mutation
      need(allowed, 'edit')
      const { task } = view
      const previousIds = responsibleIdsOf(task)
      const added = [...new Set(input.responsibleIds)].filter(id => !previousIds.includes(id))
      if (added.length === 0) return { task: taskForViewer(actor, task, view.ctx, view.subtasks), changed: false }

      const updated = await this.applyUpdate(actor, {
        responsibleIds: [...previousIds, ...added],
      }, {}, mutation, { replaceHotTaskId: input.replaceHotTaskId })
      return { task: updated, changed: true }
    }, result => result.changed, true)
    return result.task
  }

  async replaceResponsible(actor: Actor, taskId: string, input: ReplaceTaskResponsibleInput): Promise<Task> {
    return this.mutate(actor, taskId, (mutation) => {
      need(mutation.allowed, 'edit')
      return this.applyUpdate(actor, {}, { expectedUpdatedAt: input.expectedUpdatedAt }, mutation, {
        replacement: { fromResponsibleId: input.fromResponsibleId, toResponsibleId: input.toResponsibleId },
        replaceHotTaskId: input.replaceHotTaskId,
      })
    }, undefined, true)
  }

  async removeResponsibles(actor: Actor, taskId: string, input: RemoveTaskResponsiblesInput): Promise<Task> {
    return this.mutate(actor, taskId, (mutation) => {
      need(mutation.allowed, 'edit')
      return this.applyUpdate(actor, {}, { expectedUpdatedAt: input.expectedUpdatedAt }, mutation, { removeIds: input.responsibleIds })
    }, undefined, true)
  }

  private async applyUpdate(
    actor: Actor,
    input: UpdateTaskInput,
    options: UpdateOptions,
    { tx, view, allowed, log, guard }: Mutation,
    responsibleUpdate?: ResponsibleUpdate,
  ): Promise<Task> {
    const { task } = view
    if (options.expectedUpdatedAt !== undefined && !sameInstant(options.expectedUpdatedAt, task.updatedAt)) {
      throw apiError(409, 'conflict', { message: STALE_TASK_MESSAGE })
    }
    const patch: Partial<NewTask> = {}
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    const edit = <K extends 'title' | 'description' | 'requiresDocument' | 'requireResultComment' | 'startDate'>(key: K, value: Task[K] | undefined) => {
      if (value === undefined || value === task[key]) return
      need(allowed, 'edit')
      Object.assign(patch, { [key]: value })
      changes[key] = { from: task[key], to: value }
    }
    edit('title', input.title)
    edit('description', input.description)
    edit('requiresDocument', input.requiresDocument)
    edit('requireResultComment', input.requireResultComment)
    edit('startDate', input.startDate)
    if (input.divisionScope !== undefined || input.divisionId !== undefined) {
      const context = await validateTaskDivision(tx, { divisionScope: input.divisionScope ?? task.divisionScope,
        divisionId: input.divisionId === undefined ? task.divisionId : input.divisionId }, task)
      if (context.divisionScope !== task.divisionScope || context.divisionId !== task.divisionId) {
        need(allowed, 'edit')
        Object.assign(patch, context)
        changes.divisionContext = { from: await taskDivisionHistoryValue(tx, task), to: await taskDivisionHistoryValue(tx, context) }
      }
    }

    const previousIds = responsibleIdsOf(task)
    const removeIds = responsibleUpdate?.removeIds
    let requestedIds = input.responsibleIds
    if (responsibleUpdate?.replacement) {
      const { fromResponsibleId, toResponsibleId } = responsibleUpdate.replacement
      if (!previousIds.includes(fromResponsibleId)) throw apiError(409, 'conflict', { message: STALE_TASK_MESSAGE })
      if (previousIds.includes(toResponsibleId)) throw invalid('Этот сотрудник уже назначен ответственным')
      requestedIds = previousIds.map(id => id === fromResponsibleId ? toResponsibleId : id)
    }
    if (removeIds) {
      const removals = new Set(removeIds)
      if (!removals.size || removals.size !== removeIds.length) throw invalid('Выберите ответственных без повторов')
      if (removeIds.some(id => !previousIds.includes(id))) throw apiError(409, 'conflict', { message: STALE_TASK_MESSAGE })
      requestedIds = previousIds.filter(id => !removals.has(id))
      if (!requestedIds.length) throw invalid('Оставьте хотя бы одного ответственного')
    }
    const teamInput = requestedIds !== undefined || input.responsibleId !== undefined ||
      input.visibility !== undefined || input.audienceUnitIds !== undefined || input.audienceOfficeIds !== undefined
    const primary = input.responsibleId ?? requestedIds?.[0] ?? task.responsibleId
    const visibility = input.visibility ?? task.visibility ?? 'legacy'
    const replacementIds = [primary, ...previousIds.slice(1).filter(id => id !== primary)]
    let ids = requestedIds ?? replacementIds
    // The single-person editor sends one id when replacing the primary on a private or legacy task.
    if (!responsibleUpdate && task.visibility !== 'open' && visibility !== 'open') {
      if (primary !== task.responsibleId && ids.length === 1 && ids[0] === primary) ids = replacementIds
      if (ids.length !== replacementIds.length || ids.some(id => !replacementIds.includes(id))) {
        throw invalid('При замене основного ответственного нужно сохранить остальных')
      }
    }
    let team: ReturnType<typeof taskTeam> | undefined
    if (teamInput) {
      const fields = {
        visibility,
        responsibleIds: ids,
        audienceUnitIds: input.audienceUnitIds ?? task.audienceUnitIds ?? [],
        audienceOfficeIds: input.audienceOfficeIds ?? task.audienceOfficeIds ?? [],
      }
      // Removal keeps the existing assignments and audience of everyone who remains.
      team = removeIds ? { responsibleId: primary, ...fields }
        : taskTeam(primary, fields, task.authorId, view.ctx.org, { allowMultipleOutsideOpen: task.visibility !== 'open' })
    }
    const assignmentChanged = !!team && JSON.stringify(previousIds) !== JSON.stringify(team.responsibleIds)
    const audienceChanged = !!team && (team.visibility !== (task.visibility ?? 'legacy') ||
      JSON.stringify(team.audienceOfficeIds) !== JSON.stringify(task.audienceOfficeIds ?? []) ||
      JSON.stringify(team.audienceUnitIds) !== JSON.stringify(task.audienceUnitIds ?? []))
    const newMembers = ids.filter(id => !previousIds.includes(id))
    if (assignmentChanged || audienceChanged) {
      need(allowed, 'edit')
      if (task.status === 'review' || view.parent?.status === 'review') throw apiError(400, 'invalid_transition', { message: POLICY_MESSAGES.invalid_transition })
      if (assignmentChanged) {
        if (actor.id !== task.authorId && !hasRight(actor, 'edit_tasks') && !ids.every(id => view.ctx.org.isBelow(id, actor.id))) throw forbidden(ASSIGN_MESSAGE)
        if (newMembers.some(id => !canAssign(actor, id, view.ctx.org))) throw forbidden(ASSIGN_MESSAGE)
        if (newMembers.some(id => task.observerIds.includes(id))) throw invalid('Наблюдателя нельзя назначить ответственным')
        const primaryChanged = primary !== task.responsibleId
        if (task.declinedAt !== null) {
          const decliner = await activeDeclinerId(tx, task)
          const removedMembers = previousIds.filter(id => !ids.includes(id))
          const promotesAdditional = primaryChanged && decliner === task.responsibleId && newMembers.length === 0
          const replacesDecliner = removedMembers.length === 1 && removedMembers[0] === decliner &&
            (newMembers.length === 1 || promotesAdditional)
          if (removeIds || !replacesDecliner) {
            throw apiError(400, 'invalid_transition', { message: 'После отказа сначала замените отказавшегося ответственного или измените срок' })
          }
          Object.assign(patch, { declinedAt: null, declineComment: null })
        }
        if (primaryChanged && previousIds.length === 1) {
          Object.assign(patch, { status: 'new', seenAt: null, startedAt: null })
        }
        if (primaryChanged) {
          patch.responsibleId = primary
          changes.responsibleId = { from: task.responsibleId, to: primary }
        }
        changes.responsibleIds = { from: previousIds, to: team!.responsibleIds }
      }
      if (audienceChanged) {
        patch.visibility = team!.visibility
        changes.audience = { from: { visibility: task.visibility, officeIds: task.audienceOfficeIds, unitIds: task.audienceUnitIds },
          to: { visibility: team!.visibility, officeIds: team!.audienceOfficeIds, unitIds: team!.audienceUnitIds } }
      }
    }

    const due = {
      dueDate: input.dueDate ?? task.dueDate,
      dueTime: input.dueTime === undefined ? task.dueTime : input.dueTime,
    }
    const dueChanged = due.dueDate !== task.dueDate || due.dueTime !== task.dueTime
    if (dueChanged) {
      need(allowed, 'changeDue')
      patch.dueDate = due.dueDate
      patch.dueTime = due.dueTime
      // A new deadline answers a decline: the task waits for the responsible again (seenAt stays).
      if (task.declinedAt !== null) Object.assign(patch, { declinedAt: null, declineComment: null })
    }
    const declineCleared = task.declinedAt !== null && patch.declinedAt === null

    const priority = input.priority ?? task.priority
    const priorityChanged = priority !== task.priority
    if (priorityChanged) {
      if (priority === 'hot') need(allowed, 'setHot', HOT_SET_MESSAGE)
      else need(allowed, 'setPriority', task.priority === 'hot' ? HOT_UNSET_MESSAGE : undefined)
      patch.priority = priority
      if (priority !== 'hot') changes.priority = { from: task.priority, to: priority }
    }
    // A cleared decline gives a hot task its slot back.
    if (priority === 'hot' && (priorityChanged || assignmentChanged || declineCleared)) {
      if (responsibleUpdate) {
        // A declined hot task was out of all slots, including the ones of unchanged responsibles.
        guard.responsibleId = primary
        guard.taskId = task.id
        const idsToClaim = declineCleared ? ids : newMembers
        if (idsToClaim.length > 0) {
          await this.claimConfirmedHotSlots(tx, actor, log, guard, idsToClaim, task, responsibleUpdate.replaceHotTaskId)
        }
      } else {
        await this.claimTeamSlots(tx, actor, log, guard, ids, task.id, input.replaceHot === true, patch.title ?? task.title)
      }
    }
    if (!assignmentChanged && Object.keys(patch).length === 0) return taskForViewer(actor, task, view.ctx, view.subtasks)
    if (assignmentChanged) patch.updatedAt = new Date(Math.max(Date.now(), Date.parse(task.updatedAt) + 1))
    await tx.update(tasks).set(patch).where(eq(tasks.id, task.id))
    if (team && (assignmentChanged || audienceChanged)) {
      await saveTaskTeam(tx, task.id, team, { previousResponsibleIds: previousIds, audienceChanged })
    }
    if (assignmentChanged && newMembers.length > 0) {
      await tx.delete(taskCoexecutors).where(and(eq(taskCoexecutors.taskId, task.id), inArray(taskCoexecutors.userId, newMembers)))
    }

    const ref = { id: task.id, title: patch.title ?? task.title }
    if (Object.keys(changes).length > 0) await log.record(ref, 'task_updated', { changes })
    if (dueChanged) await log.record(ref, 'due_changed', { from: dueOf(task), to: due })
    if (priorityChanged && priority === 'hot') await log.record(ref, 'hot_set', { from: task.priority })
    await closeStaleHotRequests(tx, log, task.id)
    return taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks)
  }

  async transition(actor: Actor, taskId: string, input: TransitionInput): Promise<Task> {
    return (await this.transitionWithReceipt(actor, taskId, input)).task
  }

  /** Return the event created by this submission, never a later post-commit resubmission. */
  async submitResult(actor: Actor, taskId: string, input: { resultComment?: string; comment?: string; withSubtasks?: true }): Promise<{ task: Task; submissionEventId: string }> {
    const result = await this.transitionWithReceipt(actor, taskId, { ...input, to: 'done' })
    if (result.submissionEventId === null) throw new Error('Submission transition did not create an event')
    return { task: result.task, submissionEventId: result.submissionEventId }
  }

  private async transitionWithReceipt(actor: Actor, taskId: string, input: TransitionInput): Promise<{ task: Task; submissionEventId: string | null }> {
    const resultComment = input.resultComment === undefined ? undefined : TaskResultComment.parse(input.resultComment)
    const result = await this.mutate(actor, taskId, mutation => this.applyTransition(actor, input, resultComment, mutation), undefined, true)
    for (const id of result.cancelledChildren) await this.announce(id, null)
    return { task: result.task, submissionEventId: result.submissionEventId }
  }

  private async applyTransition(actor: Actor, input: TransitionInput, resultComment: string | undefined, { tx, view, log, guard }: Mutation) {
    const cancelledChildren: string[] = []
    let submissionEventId: string | null = null
    const { task } = view
    const cancelled = input.cancelled === true
    const submitting = !cancelled && (input.to === 'done' || input.to === 'review')
    if (submitting && !responsibleIdsOf(task).includes(actor.id)) throw forbidden('Сдать задачу может только ответственный')
    if (submitting && (task.status === 'review' || task.status === 'done')) {
      throw apiError(409, 'conflict', { message: 'Задача уже сдана: обновите карточку' })
    }
    if (task.status === 'done' && input.to === 'in_progress' && view.parent?.status === 'review') {
      throw apiError(409, 'conflict', { message: 'Основная задача на проверке: сначала верните её в работу' })
    }
    // Always query real children, independently of a viewer's projected counters.
    const open = (submitting || cancelled) ? await lockOpenSubtasks(tx, task.id, TASK_LOCK_OPTIONS) : []
    const checked = checkTransition(actor, task, input.to, { ...input, org: view.ctx.org, resultComment, subtasks: open })
    if (!checked.ok) {
      if (checked.code === 'subtasks_open') {
        const names = await fullNames(tx, open.map((sub) => sub.responsibleId))
        const subtasks: SubtaskRefDto[] = open.filter(sub => canSee(actor, sub, { org: view.ctx.org, parent: task })).map((sub) => ({
          id: sub.id, title: sub.title, responsibleName: names.get(sub.responsibleId) ?? 'сотрудник',
        }))
        throw apiError(400, checked.code, { message: POLICY_MESSAGES[checked.code], subtasks })
      }
      throw apiError(checked.code === 'forbidden' ? 403 : 400, checked.code, { message: POLICY_MESSAGES[checked.code] })
    }
    const comment = input.comment?.trim()
    const now = new Date()
    if (submitting) {
      const reviewRequired = responsibleIdsOf(task).length > 1 || task.authorId !== task.responsibleId
      const to = reviewRequired ? 'review' : 'done'
      await tx.update(tasks).set({
        status: to, completedAt: reviewRequired ? null : now, cancelled: false,
        declinedAt: null, declineComment: null, resultComment: resultComment || null,
        ...(task.startedAt === null ? { startedAt: now } : {}),
      }).where(eq(tasks.id, task.id))
      submissionEventId = await log.record(task, 'task_submitted', {
        from: task.status, to, resultComment: resultComment || null, reviewRequired,
        ...dueOf(task),
        ratingManagerIds: ratingManagerIds(view.ctx.org, task.authorId, responsibleIdsOf(task)),
        ...(comment ? { comment } : {}),
      })
      // Use the immutable event's actual timestamp for both the task and future completion snapshots.
      const [submission] = await tx.select({ at: taskEvents.at }).from(taskEvents).where(eq(taskEvents.id, submissionEventId))
      await tx.update(tasks).set({ lastSubmittedAt: submission!.at }).where(eq(tasks.id, task.id))
      if (!reviewRequired) await log.record(task, 'task_completed', {
        from: task.status, to: 'done', submissionEventId, submittedAt: submission!.at.toISOString(),
        resultComment: resultComment || null, ...(comment ? { comment } : {}),
      })
      const ticked = await tickChecklists(tx, [task.id])
      const count = ticked.get(task.id) ?? 0
      if (count > 0) await log.record(task, 'checklist_items_done', { count })
    } else if (cancelled) {
      const submission = task.status === 'review' ? await latestSubmission(tx, task.id) : undefined
      await tx.update(tasks).set({
        status: 'done', completedAt: now, cancelled: true, declinedAt: null, declineComment: null,
      }).where(eq(tasks.id, task.id))
      await log.record(task, 'task_cancelled', {
        from: task.status, to: 'done', comment,
        ...(submission ? { submissionEventId: submission.id } : {}),
      })
      // Cancellation retains the established cascade; completion never closes a child.
      for (const sub of open) {
        if (!allowedActions(actor, sub, { org: view.ctx.org, parent: task }).cancel) throw forbidden('Нет права отменить одну из подзадач')
        const childSubmission = sub.status === 'review' ? await latestSubmission(tx, sub.id) : undefined
        await tx.update(tasks).set({
          status: 'done', completedAt: now, cancelled: true, declinedAt: null, declineComment: null,
        }).where(eq(tasks.id, sub.id))
        await log.record(sub, 'task_cancelled', {
          from: sub.status, to: 'done', byParent: { id: task.id, title: task.title },
          ...(childSubmission ? { submissionEventId: childSubmission.id } : {}),
        })
        await closeStaleHotRequests(tx, log, sub.id)
        cancelledChildren.push(sub.id)
      }
    } else if (task.status === 'done') {
      if (task.priority === 'hot') await this.claimTeamSlots(tx, actor, log, guard, responsibleIdsOf(task), task.id, false, task.title)
      await tx.update(tasks).set({ status: input.to, completedAt: null, cancelled: false }).where(eq(tasks.id, task.id))
      await log.record(task, 'task_reopened', { from: task.status, to: input.to, comment })
    } else {
      await tx.update(tasks).set({
        status: input.to, ...(task.startedAt === null ? { startedAt: now } : {}),
      }).where(eq(tasks.id, task.id))
      await log.record(task, 'task_started', { from: task.status, to: input.to, ...(comment ? { comment } : {}) })
    }
    await closeStaleHotRequests(tx, log, task.id)
    return { task: taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks), cancelledChildren, submissionEventId }
  }

  /** A decision is bound to the exact submission the reviewer saw. */
  async review(actor: Actor, taskId: string, input: ReviewTaskResultInput): Promise<Task> {
    const decision = ReviewTaskResultInput.parse(input)
    return this.mutate(actor, taskId, async ({ tx, view, log }) => {
      const { task } = view
      if (!canReviewTask(actor, task, view.ctx.org)) throw forbidden('Результат принимает или возвращает постановщик либо собственник')
      const submission = task.status === 'review' ? await latestSubmission(tx, task.id) : undefined
      if (!submission || submission.id !== decision.submissionEventId) {
        throw apiError(409, 'conflict', { message: 'Эта сдача уже рассмотрена или заменена: обновите карточку' })
      }
      if (decision.action === 'accept') {
        const open = await lockOpenSubtasks(tx, task.id, TASK_LOCK_OPTIONS)
        if (open.length > 0) throw apiError(400, 'subtasks_open', { message: POLICY_MESSAGES.subtasks_open })
        if (task.requiresDocument && task.attachmentCount === 0) throw apiError(400, 'document_required', { message: POLICY_MESSAGES.document_required })
        await tx.update(tasks).set({ status: 'done', completedAt: new Date(), cancelled: false }).where(eq(tasks.id, task.id))
        await log.record(task, 'task_completed', {
          from: 'review', to: 'done', submissionEventId: submission.id, submittedAt: submission.at.toISOString(),
          resultComment: submission.payload.resultComment ?? null,
        })
      } else {
        await tx.update(tasks).set({ status: 'in_progress', completedAt: null, cancelled: false }).where(eq(tasks.id, task.id))
        await log.record(task, 'task_returned', {
          from: 'review', to: 'in_progress', submissionEventId: submission.id, comment: decision.comment,
        })
      }
      await closeStaleHotRequests(tx, log, task.id)
      return taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks)
    }, undefined, true)
  }

  /** The responsible opens a task waiting for acceptance: first time wins, later calls change nothing. */
  async markSeen(actor: Actor, taskId: string): Promise<void> {
    await this.mutate(
      actor,
      taskId,
      async ({ tx, view }) => {
        const { task } = view
        if (!responsibleIdsOf(task).includes(actor.id) || task.status !== 'new' || task.seenAt !== null) return false
        await tx.update(tasks).set({ seenAt: new Date() }).where(eq(tasks.id, task.id))
        return true
      },
      // A repeated call changes nothing, so nobody gets a live update for it.
      (changed) => changed,
    )
  }

  /** «Отказаться»: the responsible hands a task waiting for acceptance back to the author with a reason. */
  async decline(actor: Actor, taskId: string, input: DeclineTaskInput): Promise<Task> {
    return this.mutate(actor, taskId, async ({ tx, view, log }) => {
      const { task } = view
      const result = checkDecline(actor, task, input.comment)
      if (!result.ok) {
        throw apiError(result.code === 'forbidden' ? 403 : 400, result.code, { message: POLICY_MESSAGES[result.code] })
      }
      const comment = input.comment.trim()
      await tx.update(tasks).set({ declinedAt: new Date(), declineComment: comment }).where(eq(tasks.id, task.id))
      await log.record(task, 'task_declined', { comment })
      await closeStaleHotRequests(tx, log, task.id)
      return taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks)
    })
  }

  /** «Напомнить»: tells the responsible at once (a forced notification, never folded into a digest). */
  async ping(actor: Actor, taskId: string): Promise<void> {
    await this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      const { task } = view
      need(allowed, 'ping')
      // mutate holds the task lock, so two simultaneous pings cannot both pass the cooldown.
      const [last] = await tx
        .select({ at: taskEvents.at })
        .from(taskEvents)
        .where(and(eq(taskEvents.taskId, task.id), eq(taskEvents.type, 'task_pinged')))
        .orderBy(desc(taskEvents.at))
        .limit(1)
      const retryAfterMs = last ? last.at.getTime() + PING_COOLDOWN_MINUTES * 60_000 - Date.now() : 0
      if (retryAfterMs > 0) {
        throw apiError(409, 'conflict', { message: `Уже напоминали в ${moscowParts(last!.at).time.slice(0, 5)}`, retryAfterMs })
      }
      const eventId = await log.record(task, 'task_pinged', { responsibleId: task.responsibleId })
      const pinger = await findUser(tx, actor.id)
      const drafts: NotificationDraft[] = responsibleIdsOf(task).map(userId => ({
        userId,
        kind: 'ping',
        taskId: task.id,
        ...pingText(pinger ? `${pinger.firstName} ${pinger.lastName}` : 'сотрудник', task.title),
        dedupeKey: `ping:${eventId}`,
        meta: { event: 'task_pinged', eventId, actorId: actor.id },
      }))
      for (const userId of await insertNotifications(tx, drafts)) log.notified.add(userId)
    })
  }

  /** Coexecutors count as a change of the task: `updatedAt` moves (decisions 28.10), so `options.expectedUpdatedAt` works for them too. */
  async setCoexecutors(actor: Actor, taskId: string, input: CoexecutorsInput, options: UpdateOptions = {}): Promise<Task> {
    return this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      const { task } = view
      if (options.expectedUpdatedAt !== undefined && !sameInstant(options.expectedUpdatedAt, task.updatedAt)) {
        throw apiError(409, 'conflict', { message: STALE_TASK_MESSAGE })
      }
      need(allowed, 'manageCoexecutors')
      const next = checkCoexecutors(actor, view.ctx.org, input.userIds, responsibleIdsOf(task), task.coexecutorIds)
      const added = next.filter((id) => !task.coexecutorIds.includes(id))
      const removed = task.coexecutorIds.filter((id) => !next.includes(id))
      if (added.length === 0 && removed.length === 0) return taskForViewer(actor, task, view.ctx, view.subtasks)

      if (removed.length > 0) {
        await tx
          .delete(taskCoexecutors)
          .where(and(eq(taskCoexecutors.taskId, task.id), inArray(taskCoexecutors.userId, removed)))
      }
      if (added.length > 0) {
        await tx.insert(taskCoexecutors).values(added.map((userId) => ({ taskId: task.id, userId })))
      }
      await log.record(task, 'coexecutors_changed', { added, removed })
      await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, task.id))
      return taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks)
    })
  }

  /** Replaces direct observation only; executor membership and existing role rights are untouched. */
  async setObservers(actor: Actor, taskId: string, input: ObserversInput, options: UpdateOptions = {}): Promise<Task> {
    return this.mutate(actor, taskId, async ({ tx, view, log }) => {
      const { task } = view
      if (options.expectedUpdatedAt !== undefined && !sameInstant(options.expectedUpdatedAt, task.updatedAt)) {
        throw apiError(409, 'conflict', { message: STALE_TASK_MESSAGE })
      }
      if (!canManageObservers(actor, task)) throw forbidden()
      const next = [...new Set(input.userIds)]
      if (input.userIds.length > 20 || next.some((id) => !isUuid(id))) throw invalid('Неверный список наблюдателей')
      const added = next.filter((id) => !task.observerIds.includes(id))
      const removed = task.observerIds.filter((id) => !next.includes(id))
      if (added.some((id) => !view.ctx.org.has(id) || !view.ctx.org.isActive(id))) throw invalid('Наблюдатель не найден или отключён')
      if (added.some((id) => !canAssign(actor, id, view.ctx.org))) throw forbidden('Наблюдателем можно добавить себя или сотрудника своего уровня и ниже')
      if (added.length === 0 && removed.length === 0) return taskForViewer(actor, task, view.ctx, view.subtasks)
      if (removed.length > 0) {
        await tx.delete(taskObservers).where(and(eq(taskObservers.taskId, task.id), inArray(taskObservers.userId, removed)))
      }
      if (added.length > 0) await tx.insert(taskObservers).values(added.map((userId) => ({ taskId: task.id, userId })))
      await log.record(task, 'observers_changed', { added, removed })
      await tx.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, task.id))
      return taskForViewer(actor, await reload(tx, task.id), view.ctx, view.subtasks)
    })
  }

  // ---------- checklist ----------

  async addChecklistItem(actor: Actor, taskId: string, input: ChecklistItemInput): Promise<ChecklistItemDto> {
    return this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      if (!canEditChecklist(allowed)) throw forbidden()
      const sort = await nextChecklistSort(tx, view.task.id)
      const [item] = await tx.insert(checklistItems).values({ taskId: view.task.id, text: input.text, sort }).returning()
      await log.record(view.task, 'checklist_item_added', { itemId: item!.id, text: item!.text })
      return toChecklistItemDto(item!)
    })
  }

  async updateChecklistItem(actor: Actor, itemId: string, input: ChecklistItemPatch): Promise<ChecklistItemDto> {
    const taskId = await this.checklistTaskId(itemId)
    return this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      const item = await findChecklistItem(tx, itemId)
      if (!item || item.taskId !== view.task.id) throw notFound('Пункт не найден')
      if (!canEditChecklist(allowed)) throw forbidden()

      const patch: { text?: string; done?: boolean } = {}
      const changes: Record<string, { from: unknown; to: unknown }> = {}
      if (input.text !== undefined && input.text !== item.text) {
        patch.text = input.text
        changes.text = { from: item.text, to: input.text }
      }
      if (input.done !== undefined && input.done !== item.done) {
        patch.done = input.done
        changes.done = { from: item.done, to: input.done }
      }
      if (Object.keys(patch).length === 0) return toChecklistItemDto(item)

      const [updated] = await tx.update(checklistItems).set(patch).where(eq(checklistItems.id, item.id)).returning()
      await log.record(view.task, 'checklist_item_updated', { itemId: item.id, changes })
      return toChecklistItemDto(updated!)
    })
  }

  async deleteChecklistItem(actor: Actor, itemId: string): Promise<void> {
    const taskId = await this.checklistTaskId(itemId)
    await this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      const item = await findChecklistItem(tx, itemId)
      if (!item || item.taskId !== view.task.id) throw notFound('Пункт не найден')
      if (!canEditChecklist(allowed)) throw forbidden()
      await tx.delete(checklistItems).where(eq(checklistItems.id, item.id))
      await log.record(view.task, 'checklist_item_removed', { itemId: item.id, text: item.text })
    })
  }

  // ---------- due change requests ----------

  async requestDueChange(actor: Actor, taskId: string, input: DueChangeRequestInput): Promise<DueRequestDto> {
    return this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      const { task } = view
      need(
        allowed,
        'requestDueChange',
        task.priority === 'hot' ? 'Срок горящей задачи не переносится' : 'Перенос срока просит ответственный',
      )
      if (await findPendingDueRequest(tx, task.id)) throw apiError(409, 'due_request_pending', { message: DUE_PENDING_MESSAGE })
      const to = { dueDate: input.dueDate, dueTime: input.dueTime ?? null }
      const [request] = await tx
        .insert(dueChangeRequests)
        .values({ taskId: task.id, requestedBy: actor.id, newDueDate: to.dueDate, newDueTime: to.dueTime, reason: input.reason })
        .returning()
      await log.record(task, 'due_change_requested', { requestId: request!.id, from: dueOf(task), to, reason: input.reason })
      return toDueRequestDto(request!)
    })
  }

  async decideDueRequest(actor: Actor, requestId: string, input: DecideDueRequestInput): Promise<TaskDetailsDto> {
    const found = await findDueRequest(this.db, requestId)
    if (!found) throw notFound('Запрос не найден')
    return this.mutate(actor, found.taskId, async ({ tx, view, allowed, log }) => {
      const { task } = view
      need(allowed, 'decideDueRequest')
      const request = await findDueRequest(tx, requestId)
      if (!request || request.state !== 'pending') {
        throw apiError(409, 'conflict', { message: 'По этому запросу уже принято решение' })
      }
      if (input.approve) need(allowed, 'changeDue')

      await tx
        .update(dueChangeRequests)
        .set({ state: input.approve ? 'approved' : 'rejected', decidedBy: actor.id, decidedAt: new Date() })
        .where(eq(dueChangeRequests.id, request.id))
      if (input.approve) {
        const to = { dueDate: request.newDueDate, dueTime: toHhmm(request.newDueTime) }
        await tx.update(tasks).set(to).where(eq(tasks.id, task.id))
        await log.record(task, 'due_changed', { from: dueOf(task), to, requestId: request.id })
      }
      const comment = input.comment?.trim()
      await log.record(task, 'due_change_decided', {
        requestId: request.id,
        approved: input.approve,
        requestedBy: request.requestedBy,
        ...(comment ? { comment } : {}),
      })
      return this.buildDetails(tx, actor, await this.view(tx, actor, task.id))
    })
  }

  // ---------- hot requests ----------

  /** The author of a task asks the author of the responsible's hot task to give up «Горит». */
  async requestHot(actor: Actor, taskId: string, input: HotRequestInput): Promise<HotRequestDto> {
    // The hot task's card gets the request too: its viewers refetch after the commit.
    let holderTaskId: string | null = null
    const dto = await this.mutate(actor, taskId, async ({ tx, view, allowed, log }) => {
      holderTaskId = null
      const { task } = view
      need(allowed, 'setHot', HOT_SET_MESSAGE)
      if (task.priority === 'hot') throw invalid('Задача уже горит')
      let holderId: string | undefined
      for (const id of responsibleIdsOf(task)) {
        holderId = (await openHotTaskIds(tx, id)).find(otherId => otherId !== task.id)
        if (holderId) break
      }
      if (!holderId) throw invalid('Просить не нужно: у ответственного нет горящей задачи, поставьте «Горит» сами')
      await lockTask(tx, holderId, TASK_LOCK_OPTIONS)
      const [holder] = await loadTasks(tx, eq(tasks.id, holderId))
      if (!holder || holder.priority !== 'hot' || holder.status === 'done' || !responsibleIdsOf(holder).some(id => responsibleIdsOf(task).includes(id))) {
        throw apiError(409, 'conflict', { message: 'Горящая задача только что изменилась: попробуйте ещё раз' })
      }
      // Use the same authority as replacement and the conflict response.
      const holderView = await this.view(tx, actor, holder.id).catch(() => null)
      if (holderView && allowedActions(actor, holderView.task, holderView.ctx).setHot) {
        throw invalid('Просить не нужно: «Горит» можно заменить сразу, поставьте его сами')
      }
      const [open] = await tx
        .select({ id: hotRequests.id })
        .from(hotRequests)
        .where(and(eq(hotRequests.taskId, task.id), eq(hotRequests.state, 'pending')))
      if (open) throw apiError(409, 'conflict', { message: 'Запрос «Горит» по этой задаче уже ждёт ответа' })
      holderTaskId = holder.id

      const comment = input.comment?.trim() || null
      const [request] = await tx
        .insert(hotRequests)
        .values({ taskId: task.id, holderTaskId: holder.id, requestedBy: actor.id, comment })
        .returning()
      const payload = { requestId: request!.id, taskId: task.id, holderTaskId: holder.id, ...(comment ? { comment } : {}) }
      const eventId = await log.record(task, 'hot_requested', { ...payload, holderTitle: holder.title })
      await log.record(holder, 'hot_requested', { ...payload, askingTitle: task.title })

      const asker = await findUser(tx, actor.id)
      const responsible = await findUser(tx, task.responsibleId)
      const fullName = (u: { firstName: string; lastName: string } | undefined) => (u ? `${u.firstName} ${u.lastName}` : 'сотрудник')
      const draft: NotificationDraft = {
        userId: holder.authorId,
        kind: 'hot_request',
        taskId: holder.id,
        ...hotRequestText({
          askerName: fullName(asker),
          askingTitle: task.title,
          responsibleName: fullName(responsible),
          holderTitle: holder.title,
          comment,
        }),
        dedupeKey: `hot_request:${request!.id}`,
        meta: { event: 'hot_requested', eventId, actorId: actor.id },
      }
      for (const userId of await insertNotifications(tx, [draft])) log.notified.add(userId)
      return toHotRequestDto(request!, { taskTitle: task.title, holderTaskTitle: holderView ? holder.title : HIDDEN_TASK_TITLE })
    })
    if (holderTaskId) await this.announce(holderTaskId, null)
    return dto
  }

  /** The holder task's author, the owner or right 11 gives way or keeps the task hot. */
  async decideHotRequest(actor: Actor, requestId: string, input: DecideHotRequestInput): Promise<HotRequestDto> {
    const found = await findHotRequest(this.db, requestId)
    if (!found) throw notFound('Запрос не найден')
    const touched = [found.taskId, found.holderTaskId]
    const viewersBefore = new Map<string, string[]>()
    let stale: string | null = null
    const result = await this.run(actor, async (tx, guard, log) => {
      viewersBefore.clear()
      stale = null
      // Both tasks, always in the same order, so two answers cannot wait for each other.
      for (const id of [...touched].sort()) await lockTask(tx, id, TASK_LOCK_OPTIONS)
      const holderView = await this.view(tx, actor, found.holderTaskId, 'write')
      const holder = holderView.task
      // The holder task is visible to the actor here (view above); the owner holds right 11 too.
      if (holder.authorId !== actor.id && !hasRight(actor, 'edit_tasks')) throw forbidden(HOT_ANSWER_MESSAGE)
      const request = await findHotRequest(tx, requestId)
      if (!request || request.state !== 'pending') {
        throw apiError(409, 'conflict', { message: 'По этому запросу уже принято решение' })
      }
      const pair = await loadHotRequestTasks(tx, request)
      const [asking] = pair
      const reason = staleReason(...pair)
      if (reason || !asking) {
        await cancelHotRequest(tx, log, request, pair, reason ?? 'задача удалена', 'system')
        stale = reason ?? 'задача удалена'
        return null
      }
      viewersBefore.set(holder.id, connectedViewers(holder, holderView.ctx))

      const comment = input.comment?.trim() || null
      guard.responsibleId = asking.responsibleId
      guard.taskId = asking.id
      if (input.approve) {
        await this.lowerHot(tx, log, holder, asking.title, asking.id)
        await this.claimTeamSlots(tx, actor, log, guard, responsibleIdsOf(asking), asking.id, false, asking.title)
        await tx.update(tasks).set({ priority: 'hot' }).where(eq(tasks.id, asking.id))
        await log.record(asking, 'hot_set', { from: asking.priority, requestId: request.id })
      } else if (asking.priority !== 'high') {
        await tx.update(tasks).set({ priority: 'high' }).where(eq(tasks.id, asking.id))
        await log.record(asking, 'task_updated', { changes: { priority: { from: asking.priority, to: 'high' } }, requestId: request.id })
      }
      const [closed] = await tx
        .update(hotRequests)
        .set({
          state: input.approve ? 'approved' : 'rejected',
          decidedBy: actor.id,
          decidedAt: new Date(),
          decisionComment: comment,
        })
        .where(eq(hotRequests.id, request.id))
        .returning()
      const payload = { requestId: request.id, approved: input.approve, requestedBy: request.requestedBy, ...(comment ? { comment } : {}) }
      const eventId = await log.record(asking, 'hot_request_decided', { ...payload, holderTaskId: holder.id })
      await log.record(holder, 'hot_request_decided', { ...payload, taskId: asking.id, askingTitle: asking.title })
      await closeStaleHotRequests(tx, log, asking.id)

      if (request.requestedBy !== actor.id) {
        const decider = await findUser(tx, actor.id)
        const draft: NotificationDraft = {
          userId: request.requestedBy,
          kind: 'hot_decision',
          taskId: asking.id,
          ...hotDecisionText({
            deciderName: decider ? `${decider.firstName} ${decider.lastName}` : 'сотрудник',
            askingTitle: asking.title,
            approved: input.approve,
            comment,
          }),
          dedupeKey: `hot_decision:${request.id}`,
          meta: { event: 'hot_request_decided', eventId, actorId: actor.id },
        }
        for (const userId of await insertNotifications(tx, [draft])) log.notified.add(userId)
      }
      return toHotRequestDto(closed!, { taskTitle: asking.title, holderTaskTitle: holder.title })
    })
    for (const id of touched) await this.announce(id, null, { viewers: viewersBefore.get(id) ?? [] })
    if (stale !== null || result === null) {
      throw apiError(409, 'conflict', { message: `Запрос потерял силу: ${stale ?? 'задачи изменились'}` })
    }
    return result
  }

  /** The one who asked takes the request back. */
  async cancelHotRequest(actor: Actor, requestId: string): Promise<void> {
    const found = await findHotRequest(this.db, requestId)
    if (!found) throw notFound('Запрос не найден')
    if (found.requestedBy !== actor.id) throw forbidden('Запрос отзывает тот, кто его отправил')
    await this.run(actor, async (tx, _guard, log) => {
      for (const id of [found.taskId, found.holderTaskId].sort()) await lockTask(tx, id, TASK_LOCK_OPTIONS)
      const request = await findHotRequest(tx, requestId)
      if (!request || request.state !== 'pending') {
        throw apiError(409, 'conflict', { message: 'Запрос уже закрыт' })
      }
      await cancelHotRequest(tx, log, request, await loadHotRequestTasks(tx, request), 'запрос отозван', 'requester')
    })
    for (const id of [found.taskId, found.holderTaskId]) await this.announce(id, null)
  }

  // ---------- helpers ----------

  /** The task, its parent and subtasks; 404 when missing or not visible to the actor. */
  private async view(conn: Conn, actor: Actor, taskId: string, access: 'read' | 'write' = 'read'): Promise<TaskView> {
    const family = await loadFamily(conn, taskId)
    const task = family.find((t) => t.id === taskId)
    if (!task) throw notFound()
    const byId = new Map(family.map((t) => [t.id, t]))
    const subtasks = family.filter((t) => t.parentId === taskId)
    const ctx = contextFrom(task, byId, subtasks, await loadOrg(conn))
    if (!canSee(actor, task, ctx)) throw notFound()
    if (access === 'write' && isScopeOnlyTaskReader(actor, task, ctx)) throw forbidden('Для этой задачи доступно только чтение')
    return { task, parent: ctx.parent, subtasks, family, ctx }
  }

  private async buildDetails(conn: Conn, actor: Actor, view: TaskView): Promise<TaskDetailsDto> {
    const { task, parent, subtasks, ctx } = view
    // Sequential: `conn` may be a transaction (one pg client).
    const checklist = await loadChecklist(conn, task.id)
    const events = await loadEvents(conn, task.id)
    const declinedById = await activeDeclinerId(conn, task)
    const pending = await findPendingDueRequest(conn, task.id)
    // Whoever sees a subtask sees its parent; checked anyway rather than assumed.
    const parentVisible = parent !== undefined && canSee(actor, parent, { org: ctx.org, subtaskParticipantIds: !task.visibility || task.visibility === 'legacy' ? participantsOf(task) : [] })
    const observationOnly = task.visibility === 'private' || task.visibility === 'open' || !canSeeThroughParticipation(actor, task, ctx)
    const history = events.map(toEventDto)
    const hotRequests = await pendingHotRequestDtos(conn, task.id)
    const submission = task.status === 'review' ? await latestSubmission(conn, task.id) : undefined
    const actions = allowedActions(actor, task, ctx)
    const returnReason = task.status === 'in_progress' && actions.complete
      ? await currentReturnReason(conn, task.id, events)
      : undefined
    const relatedIds = [...history.filter(event => observationOnly || referencesHotTask(event)).flatMap(relatedTaskIds),
      ...hotRequests.flatMap((request) => [request.taskId, request.holderTaskId])]
    const visibleRelatedIds = new Set([task.id, ...(relatedIds.length > 0 ? (await tasksByIds(conn, actor, ctx.org, relatedIds)).map((related) => related.id) : [])])
    // The attribution shown in a restricted tree can be a different person. Do not
    // suggest their reports or disclose reporting lines outside the viewer's tree.
    let openResponsibleCandidateIds: string[] | undefined
    if (task.visibility === 'open' && actions.edit) {
      const visible = ctx.org.viewerScopeOf(actor.id)
      const assigned = new Set([...responsibleIdsOf(task), ...task.observerIds])
      openResponsibleCandidateIds = visible.has(task.authorId)
        ? ctx.org.reportsOf(task.authorId).filter(id =>
          visible.has(id) && !assigned.has(id) && canAssign(actor, id, ctx.org) &&
          (actor.id === task.authorId || hasRight(actor, 'edit_tasks') || ctx.org.isBelow(id, actor.id)))
        : []
    }
    return {
      task: taskForViewer(actor, task, ctx, subtasks),
      ...(declinedById && { declinedById }),
      ...(openResponsibleCandidateIds && { openResponsibleCandidateIds }),
      currentSubmission: submission ? { eventId: submission.id, submittedAt: submission.at.toISOString() } : null,
      ...(returnReason && { currentReturnReason: returnReason }),
      parent: parentVisible ? (await tasksByIds(conn, actor, ctx.org, [parent.id])).find((related) => related.id === parent.id) ?? null : null,
      subtasks: subtasks.filter((sub) => canSee(actor, sub, { org: ctx.org, parent: task }))
        .map((sub) => taskForViewer(actor, sub, { org: ctx.org, parent: task })),
      checklist: checklist.map(toChecklistItemDto),
      events: await this.historyForViewer(conn, actor, view, history, visibleRelatedIds),
      pendingDueRequest: pending ? toDueRequestDto(pending) : null,
      hotRequests: observationOnly
        ? hotRequests.filter(request => visibleRelatedIds.has(request.taskId) && visibleRelatedIds.has(request.holderTaskId))
        : hotRequests.map(request => ({
          ...request,
          taskTitle: visibleRelatedIds.has(request.taskId) ? request.taskTitle : HIDDEN_TASK_TITLE,
          holderTaskTitle: visibleRelatedIds.has(request.holderTaskId) ? request.holderTaskTitle : HIDDEN_TASK_TITLE,
        })),
      allowedActions: actions,
    }
  }

  /** 409 hot_limit; carries the other task's title only when the actor may see that task. */
  private async hotLimitError(conn: Conn, actor: Actor, conflictingTaskId: string | undefined) {
    if (!conflictingTaskId) return apiError(409, 'hot_limit', { message: HOT_LIMIT_MESSAGE })
    let conflictingTaskTitle: string | undefined
    let readOnly = false
    let canReplace = false
    try {
      const view = await this.view(conn, actor, conflictingTaskId)
      conflictingTaskTitle = view.task.title
      readOnly = isScopeOnlyTaskReader(actor, view.task, view.ctx)
      canReplace = allowedActions(actor, view.task, view.ctx).setHot
    } catch {
      // Not visible (404): the id stays, the title does not.
    }
    const [holder] = await loadTasks(conn, eq(tasks.id, conflictingTaskId))
    const authorId = holder && (conflictingTaskTitle !== undefined || holder.visibility === 'legacy')
      ? visibleAuthorId(holder, actor.id, await loadOrg(conn)) : undefined
    return apiError(409, 'hot_limit', {
      message: HOT_LIMIT_MESSAGE,
      conflictingTaskId,
      ...(authorId ? { conflictingTaskAuthorId: authorId } : {}),
      ...(conflictingTaskTitle !== undefined ? { conflictingTaskTitle } : {}),
      ...(readOnly ? { conflictingTaskReadOnly: true } : {}),
      ...(canReplace ? { conflictingTaskCanReplace: true } : {}),
    })
  }

  /**
   * Makes room for `taskId` (or a task being created, id '') among the responsible's hot tasks. Without
   * `replace` a second hot task is a 409; with it the other hot task drops to «Высокий» (history and
   * notifications as for any priority change), provided the actor may change «Горит» on it.
   */
  private async claimTeamSlots(tx: Conn, actor: Actor, log: EventLog, guard: HotGuard, ids: string[], taskId: string, replace: boolean, title: string) {
    for (const id of [...ids].sort()) {
      await this.lockHotSlot(tx, id)
      await this.claimHotSlot(tx, actor, log, guard, id, taskId, replace, title)
    }
  }

  private async lockHotSlot(tx: Conn, responsibleId: string): Promise<void> {
    // Serialize all active hot slots, including additional responsibles outside the legacy unique index.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'hot-task:' + responsibleId}, 0))`)
  }

  private async claimConfirmedHotSlots(
    tx: Conn,
    actor: Actor,
    log: EventLog,
    guard: HotGuard,
    ids: string[],
    task: Task,
    // Only the original open-task form confirms a single conflict without an ID.
    replaceHotTaskId?: string | true,
  ): Promise<void> {
    for (const id of [...ids].sort()) await this.lockHotSlot(tx, id)

    const findConflict = async (): Promise<string | undefined> => {
      let conflict: string | undefined
      for (const id of ids) {
        for (const hotId of await openHotTaskIds(tx, id)) {
          if (hotId === task.id) continue
          if (conflict && conflict !== hotId) {
            throw apiError(409, 'conflict', { message: 'У ответственных разные горящие задачи. Сначала снимите «Горит» с лишних задач или выберите другой приоритет' })
          }
          conflict = hotId
        }
      }
      return conflict
    }

    const conflict = await findConflict()
    if (!conflict) return
    if (replaceHotTaskId !== true && conflict !== replaceHotTaskId) throw await this.hotLimitError(tx, actor, conflict)
    await lockTask(tx, conflict, TASK_LOCK_OPTIONS)

    const currentConflict = await findConflict()
    if (!currentConflict) return
    if (currentConflict !== conflict) throw await this.hotLimitError(tx, actor, currentConflict)
    await this.replaceHotHolder(tx, actor, log, guard, currentConflict, task.title, task.id)
  }

  private async claimHotSlot(
    tx: Conn,
    actor: Actor,
    log: EventLog,
    guard: HotGuard,
    responsibleId: string,
    taskId: string,
    replace: boolean,
    forTitle: string,
  ): Promise<void> {
    guard.responsibleId = responsibleId
    guard.taskId = taskId
    const result = checkHotLimit(await openHotTaskIds(tx, responsibleId), taskId)
    if (result.ok) return
    if (!replace) throw await this.hotLimitError(tx, actor, result.conflictingTaskId)

    // The edited task is already locked by mutate; lock the other one, then look again.
    await lockTask(tx, result.conflictingTaskId, TASK_LOCK_OPTIONS)
    const again = checkHotLimit(await openHotTaskIds(tx, responsibleId), taskId)
    if (again.ok) return
    if (again.conflictingTaskId !== result.conflictingTaskId) await lockTask(tx, again.conflictingTaskId, TASK_LOCK_OPTIONS)
    await this.replaceHotHolder(tx, actor, log, guard, again.conflictingTaskId, forTitle, taskId)
  }

  private async replaceHotHolder(
    tx: Conn, actor: Actor, log: EventLog, guard: HotGuard, holderId: string, forTitle: string, forTaskId: string,
  ): Promise<void> {
    let view: TaskView
    try {
      view = await this.view(tx, actor, holderId)
    } catch {
      throw forbidden(replaceHotMessage())
    }
    if (!allowedActions(actor, view.task, view.ctx).setHot) throw forbidden(replaceHotMessage(view.task.title))
    await this.lowerHot(tx, log, view.task, forTitle, forTaskId)
    guard.lowered.push({ id: view.task.id, title: view.task.title })
  }

  /** The hot task drops to «Высокий» (history, notifications) and the requests that relied on it close. */
  private async lowerHot(tx: Conn, log: EventLog, other: Task, forTitle: string, forTaskId: string): Promise<void> {
    if (other.status === 'review') throw apiError(409, 'conflict', { message: 'Горящая задача на проверке' })
    await tx.update(tasks).set({ priority: 'high' }).where(eq(tasks.id, other.id))
    await log.record(other, 'task_updated', {
      changes: { priority: { from: 'hot', to: 'high' } },
      replacedForTitle: forTitle,
      ...(forTaskId ? { replacedForTaskId: forTaskId } : {}),
    })
    await closeStaleHotRequests(tx, log, other.id)
  }

  private async checklistTaskId(itemId: string): Promise<string> {
    const item = await findChecklistItem(this.db, itemId)
    if (!item) throw notFound('Пункт не найден')
    return item.taskId
  }

  /** Locks the task, checks visibility (404) and runs `fn` in one transaction; then tells connected viewers. */
  private async mutate<T>(
    actor: Actor,
    taskId: string,
    fn: (m: Mutation) => Promise<T>,
    shouldAnnounce: (value: T) => boolean = () => true,
    familyLock = false,
  ): Promise<T> {
    if (!isUuid(taskId)) throw notFound()
    let parentId: string | null = null
    let before: TaskBefore = { viewers: [] }
    const result = await this.run(actor, async (tx, guard, log) => {
      parentId = null
      before = { viewers: [] }
      if (familyLock) await lockTaskFamily(tx, taskId, TASK_LOCK_OPTIONS)
      else await lockTask(tx, taskId, TASK_LOCK_OPTIONS)
      const view = await this.view(tx, actor, taskId, 'write')
      parentId = view.task.parentId
      before = { viewers: connectedViewers(view.task, view.ctx), participants: participantsKey(view.family) }
      return fn({ tx, view, guard, allowed: allowedActions(actor, view.task, view.ctx), log })
    })
    if (shouldAnnounce(result)) await this.announce(taskId, parentId, before)
    return result
  }

  /**
   * After the commit: the live events for the task (to whoever sees it, and to whoever saw it before: publishTaskChanged) and for the
   * parent, whose progress counts subtasks.
   */
  private async announce(taskId: string, parentId: string | null, before?: TaskBefore): Promise<void> {
    await this.tell(taskId, before)
    if (parentId !== null) await this.tell(parentId)
  }

  /**
   * The change is committed, so a live event that cannot be sent (the pool is busy, the database is away) is not an error of the
   * request: clients catch up on their next load or reconnect. It leaves a line in the log, with no address in it.
   */
  private async tell(taskId: string, before?: TaskBefore): Promise<void> {
    try {
      await publishTaskChanged(this.db, taskId, before)
    } catch (error) {
      this.notifier?.log?.warn({ err: error, taskId }, 'live update not sent')
    }
  }

  /**
   * A transaction whose unique violations (concurrent writers) become the same 409s as the pre-checks.
   * The notifications its events caused are written at its end and announced after the commit.
   */
  private async run<T>(actor: Actor, fn: (tx: Conn, guard: HotGuard, log: EventLog) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      // Every retry starts after a full rollback, with fresh events, notices and post-commit work.
      const guard: HotGuard = { lowered: [] }
      let log: EventLog | undefined
      let result: T
      try {
        result = await this.db.transaction(async (tx) => {
          await lockStructure(tx, 'read')
          // Explicit lifecycle locks use NOWAIT. Implicit FK, hot-request and secondary UPDATE locks
          // must also release the entire attempt instead of waiting in a cross-task cycle.
          await tx.execute(sql`set local lock_timeout = '100ms'`)
          const fresh = await currentActor(tx, actor)
          if (actor.role !== fresh.role || (actor.role === 'owner' || !!actor.isAdmin) !== fresh.isAdmin ||
              [...rightsOf(actor)].sort().join() !== [...rightsOf(fresh)].sort().join() ||
              !sameTaskVisibilityScope(actor.taskVisibilityScope, fresh.taskVisibilityScope)) {
            throw apiError(409, 'actor_changed', { message: 'Ваши права изменились: обновите данные и повторите действие' })
          }
          log = new EventLog(tx, actor)
          const value = await fn(tx, guard, log)
          await log.flush()
          return value
        })
      } catch (error) {
        const pg = error as { code?: string; cause?: { code?: string } }
        const code = pg.cause?.code ?? pg.code
        if (code === '55P03' || code === '40P01') {
          if (code === '40P01') {
            const detail = { code, attempt: attempt + 1 }
            if (this.notifier?.log) this.notifier.log.warn(detail, 'task mutation deadlock rolled back')
            else console.warn('task mutation deadlock rolled back', detail)
          }
          if (attempt >= CONTENTION_BACKOFF_MS.length) {
            throw apiError(409, 'conflict', { message: 'Задачи сейчас изменяются: обновите данные и повторите действие' })
          }
          await new Promise((resolve) => setTimeout(resolve, CONTENTION_BACKOFF_MS[attempt]))
          continue
        }
        const constraint = uniqueViolation(error)
        if (constraint === 'tasks_one_hot_per_responsible') {
          const ids = guard.responsibleId ? await openHotTaskIds(this.db, guard.responsibleId) : []
          const conflictingTaskId = ids.find((id) => id !== guard.taskId)
          throw await this.hotLimitError(this.db, actor, conflictingTaskId)
        }
        if (constraint === 'due_change_requests_one_pending') {
          throw apiError(409, 'due_request_pending', { message: DUE_PENDING_MESSAGE })
        }
        throw error
      }
      // Outside the retry catch: once committed, no delivery error can replay the mutation.
      this.notifier?.afterCommit(log!.notified)
      publishAttentionChanged(log!.attentionChanged)
      publishRemindersChanged(log!.remindersChanged)
      // «Горит» taken from another task to make room: that task changed too, though its card was not touched.
      for (const { id } of guard.lowered) await this.announce(id, null)
      return result
    }
  }
}

async function reload(conn: Conn, taskId: string): Promise<Task> {
  const [task] = await loadTasks(conn, eq(tasks.id, taskId))
  return task!
}

/**
 * Deduplicated coexecutors, never the responsible. Newly added ones follow the assignment rule (active,
 * own level or lower); people already on the task stay even if they have moved or been disabled since.
 */
function checkCoexecutors(actor: Actor, org: Org, userIds: string[], responsibleIds: string[], current: string[]): string[] {
  const ids = [...new Set(userIds)]
  if (ids.some(id => responsibleIds.includes(id))) throw invalid('Ответственный не может быть соисполнителем')
  const added = ids.filter((id) => !current.includes(id))
  if (added.some((id) => !org.has(id) || !org.isActive(id))) throw invalid('Соисполнитель не найден или отключён')
  if (added.some((id) => !canAssign(actor, id, org))) throw forbidden('Соисполнителем можно добавить себя или сотрудника своего уровня и ниже')
  return ids
}
