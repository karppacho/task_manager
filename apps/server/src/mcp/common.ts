import { responsibleIdsOf } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js'
import {
  attachLink,
  buildOrg,
  type Org,
  canAssign,
  isOverdue,
  normalizeSearch,
  PRIORITIES,
  PRIORITY_LABELS,
  TASK_STATUSES,
  TASK_STATUS_LABELS,
  taskLink,
  type Actor,
  type ApiErrorCode,
  type Task,
  type UserDto,
} from '@task-manager/shared/model'
import { and, eq, isNull, lt, sql } from 'drizzle-orm'
import { z, ZodError, type ZodRawShape } from 'zod'
import type { Db } from '../db/client'
import { mcpRequests } from '../db/schema'
import { ApiHttpError } from '../http/errors'
import type { AttachmentService } from '../modules/attachments/service'
import type { ChatService } from '../modules/chats/service'
import type { NotificationService } from '../modules/notifications/service'
import type { TaskService } from '../modules/tasks/service'
import { lockStructure } from '../modules/org/locks'
import { loadOrg } from '../modules/org/org'
import { currentActor } from '../modules/admin/guards'
import { mcpExecution } from './execution'
import { executedReceipt, removedReceipt, sanitizeReceipt } from './receipts'
import { FileOut } from './file-ref'
import type { McpCredential } from './credential'
import type { OwnershipService } from '../modules/ownership/service'

/**
 * The shared base of the MCP tools (tools/read.ts, people.ts, write.ts, content.ts). Rules for every tool:
 * - register it with defineTool: arguments are checked there with Russian messages, writes are rate limited;
 * - annotations from READ_ONLY / WRITE / IDEMPOTENT / DESTRUCTIVE (cancel, decline, delete → DESTRUCTIVE: the client asks to confirm);
 * - an outputSchema for every new or changed tool (see add_comment in tools/content.ts), TaskOut for a task, CommentOut
 *   for a comment; it lists every key of the success answer, nested ones too (clients reject undeclared keys);
 * - errors through fail() or by throwing the services' ApiHttpError: one envelope (code, category, retryable, field, details);
 * - writes that create something take request_id and run through once().
 */

export interface McpServices {
  tasks: TaskService
  chats: ChatService
  notifications: NotificationService
  attachments: AttachmentService
  ownership?: OwnershipService
}

/** Everything a tool needs: who acts (with `via`, the assistant's name), the web app's services, the write limiter. */
export interface McpContext {
  actor: Actor
  /** Trusted transport metadata; never accepted from tool arguments or published in an answer. */
  credential?: McpCredential
  ip?: string | null
  services: McpServices
  db: Db
  limiter: WriteLimiter
  /** PUBLIC_URL without the trailing slash: links to tasks. */
  publicUrl: string
  now: () => Date
  /** Unexpected errors: they reach the server log, the assistant gets a short «внутренняя ошибка». */
  logError: (error: unknown) => void
  /** Notes for the server log (the host of a file link, never a signed address). */
  logInfo: (data: Record<string, unknown>, message: string) => void
  /** Hosts attach_file may download from (MCP_FILE_HOSTS, parsed). */
  fileHosts: string[]
}

// ---------- results and errors ----------

export function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent }
}

/**
 * What kind of refusal it is, so the assistant reacts right: validation — fix the arguments; forbidden and rule —
 * explain the limit to the person, do not ask for the fields again; not_found; conflict — the state changed or is
 * taken; rate_limit — wait retry_after_ms.
 */
export type ErrorCategory = 'validation' | 'forbidden' | 'not_found' | 'conflict' | 'rule' | 'rate_limit' | 'unauthorized' | 'internal'

export interface ToolError {
  /** Stable machine code: the ApiErrorCode of the web API or an MCP one (unknown_person, throttled, …). */
  code: string
  category: ErrorCategory
  /** True when the same call may succeed later as is. */
  retryable?: boolean
  /** The argument at fault (snake_case, as in inputSchema). */
  field?: string
  details?: Record<string, unknown>
  retry_after_ms?: number
  candidates?: PersonCandidate[]
}

export function fail(text: string, error: ToolError): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: { error: true, message: text, ...error, retryable: error.retryable ?? error.retry_after_ms !== undefined },
    isError: true,
  }
}

const ERROR_TEXTS: Record<number, string> = {
  401: 'Доступ закончился: подключите нейросеть заново.',
  403: 'Недостаточно прав для этого действия.',
  404: 'Не найдено (или у вас нет доступа к этой задаче).',
  409: 'Конфликт: действие сейчас невозможно.',
  429: 'Слишком много действий подряд: подождите немного.',
}

const CATEGORY_BY_CODE: Partial<Record<ApiErrorCode, ErrorCategory>> = {
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  not_found: 'not_found',
  validation: 'validation',
  throttled: 'rate_limit',
  invalid_transition: 'rule',
  document_required: 'rule',
  comment_required: 'rule',
  subtasks_open: 'rule',
  subtask_document_required: 'rule',
  hot_limit: 'conflict',
  due_request_pending: 'conflict',
  conflict: 'conflict',
}

/** The argument a policy refusal is about. */
const FIELD_BY_CODE: Partial<Record<ApiErrorCode, string>> = { comment_required: 'comment' }

function fromApiError(error: ApiHttpError): CallToolResult {
  const { body, status } = error
  const category =
    CATEGORY_BY_CODE[body.error] ?? (status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 409 ? 'conflict' : 'validation')
  const details: Record<string, unknown> = {}
  // Only declared, non-secret administrative context can leave an API error.
  if (body.error === 'unit_head_active') {
    const parsed = z.object({ unitId: z.string() }).safeParse(body.details)
    if (parsed.success) Object.assign(details, parsed.data)
  }
  if (body.error === 'unit_head_conflict') {
    const parsed = z.object({
      reason: z.literal('ownership_structure_conflict'),
      conflicts: z.array(z.object({ unitId: z.string(), unitName: z.string(), headUserId: z.string(),
        userIds: z.array(z.string()), reason: z.enum(['inactive_head', 'outside_head']) })),
    }).safeParse(body.details)
    if (parsed.success) Object.assign(details, parsed.data)
  }
  if (body.conflictingTaskId) details.conflicting_task_id = body.conflictingTaskId
  if (body.conflictingTaskTitle) details.conflicting_task_title = body.conflictingTaskTitle
  if (body.conflictingTaskAuthorId) details.conflicting_task_author_id = body.conflictingTaskAuthorId
  const field = FIELD_BY_CODE[body.error]
  return fail(body.message ?? ERROR_TEXTS[status] ?? 'Не удалось выполнить действие.', {
    code: body.error,
    category,
    ...(field ? { field } : {}),
    ...(Object.keys(details).length > 0 ? { details } : {}),
    ...(body.retryAfterMs !== undefined ? { retry_after_ms: body.retryAfterMs } : {}),
  })
}

/** Turns service errors (ApiHttpError, zod) into a tool error in the common envelope; anything else is logged. */
export async function guard(ctx: McpContext, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApiHttpError) return fromApiError(error)
    if (error instanceof ZodError) return invalidArguments(error, undefined)
    ctx.logError(error)
    return fail('Внутренняя ошибка сервера. Попробуйте ещё раз чуть позже.', { code: 'internal', category: 'internal', retryable: true })
  }
}

// ---------- arguments: Russian validation ----------

const TYPE_NAMES: Record<string, string> = {
  string: 'строка',
  number: 'число',
  int: 'целое число',
  boolean: 'true или false',
  array: 'список',
  object: 'объект',
}

const at = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>((current, key) => (current !== null && typeof current === 'object' ? (current as Record<PropertyKey, unknown>)[key] : undefined), value)

/** One zod issue as a short Russian sentence about the argument. */
function issueText(issue: z.core.$ZodIssue, args: unknown): { text: string; field: string; limit?: number } {
  const field = issue.path.map(String).join('.') || 'arguments'
  const value = at(args, issue.path)
  const own = /[а-яё]/i.test(issue.message) ? issue.message : null
  switch (issue.code) {
    case 'invalid_type':
      if (args !== undefined && value === undefined) return { text: `Не указан параметр ${field}.`, field }
      return { text: `Параметр ${field}: неверный тип, нужно ${TYPE_NAMES[issue.expected] ?? issue.expected}.`, field }
    case 'too_small': {
      const min = Number(issue.minimum)
      if (issue.origin === 'string') {
        const text = min <= 1 ? `Параметр ${field} не может быть пустым.` : `Параметр ${field}: не короче ${min} символов.`
        return { text, field, limit: min }
      }
      if (issue.origin === 'array') return { text: `Параметр ${field}: не меньше ${min} элементов.`, field, limit: min }
      return { text: `Параметр ${field}: не меньше ${min}.`, field, limit: min }
    }
    case 'too_big': {
      const max = Number(issue.maximum)
      if (issue.origin === 'string') {
        const now = typeof value === 'string' ? ` (сейчас ${value.trim().length})` : ''
        return { text: `Параметр ${field}: не длиннее ${max} символов${now}.`, field, limit: max }
      }
      if (issue.origin === 'array') return { text: `Параметр ${field}: не больше ${max} элементов.`, field, limit: max }
      return { text: `Параметр ${field}: не больше ${max}.`, field, limit: max }
    }
    case 'invalid_value':
      return { text: `Параметр ${field}: допустимые значения — ${issue.values.map(String).join(', ')}.`, field }
    default:
      return { text: `Параметр ${field}: ${own ?? 'некорректное значение'}.`, field }
  }
}

function invalidArguments(error: ZodError, args: unknown): CallToolResult {
  // One sentence per argument: a bad date fails both the format and the calendar check.
  const issues = error.issues
    .map((issue) => issueText(issue, args))
    .filter((issue, index, all) => all.findIndex((other) => other.field === issue.field) === index)
  return fail(issues.slice(0, 3).map((issue) => issue.text).join(' '), {
    code: 'validation',
    category: 'validation',
    field: issues[0]?.field,
    details: { issues: issues.map(({ field, text, limit }) => ({ field, message: text, ...(limit !== undefined ? { limit } : {}) })) },
  })
}

// ---------- tools ----------

/** Only reads. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false }
/** Changes something; the same call again does it again (create, comment). */
export const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
/** Changes something; the same call again changes nothing more (set a field, take into work). */
export const IDEMPOTENT: ToolAnnotations = { ...WRITE, idempotentHint: true }
/** Cancels, declines or deletes: the client should ask the person to confirm. */
export const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }

export interface ToolSpec<Shape extends ZodRawShape> {
  title: string
  description: string
  /** `_meta` of the tool as published (attach_file: `openai/fileParams`). */
  meta?: Record<string, unknown>
  /** Strict schema (limits, formats): published as is and checked by defineTool with Russian messages. */
  input: Shape
  /** Reject undeclared arguments for tools that opt into a closed input contract. */
  strictInput?: boolean
  /** The success answer's structuredContent; every key the tool returns must be here (see publishedOutput). */
  output?: ZodRawShape
  annotations: ToolAnnotations
}

/**
 * Keys any structured answer may carry besides the tool's own: the error envelope of fail() and `repeated` of once().
 * Clients check structuredContent against the published outputSchema (additionalProperties: false) — the MCP SDK
 * client does it for error answers too — so these are part of every outputSchema.
 */
const RESULT_EXTRAS: ZodRawShape = {
  error: z.literal(true).optional(),
  message: z.string().optional(),
  code: z.string().optional(),
  category: z.string().optional(),
  retryable: z.boolean().optional(),
  field: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  retry_after_ms: z.number().optional(),
  candidates: z.array(z.object({ id: z.string(), name: z.string(), job_title: z.string() })).optional(),
  repeated: z.boolean().optional().describe('true — это повтор запроса с тем же request_id, второй раз ничего не сделано'),
  removed: z.boolean().optional().describe('Связанные данные удалены; сохранён только безопасный исполненный receipt'),
}

/** The outputSchema as published: the tool's keys become optional (an error answer has none of them) plus RESULT_EXTRAS. */
function publishedOutput(output: ZodRawShape): ZodRawShape {
  return { ...Object.fromEntries(Object.entries(output).map(([key, schema]) => [key, z.optional(schema)])), ...RESULT_EXTRAS }
}

/**
 * Registers a tool: checks the arguments against `input` (the SDK's own English check is switched off in
 * createMcpServer), counts writes against the per-person limit and wraps everything in guard().
 */
export function defineTool<Shape extends ZodRawShape>(
  server: McpServer,
  kit: Kit,
  name: string,
  spec: ToolSpec<Shape>,
  run: (args: z.output<z.ZodObject<Shape>>) => Promise<CallToolResult>,
): void {
  const schema = spec.strictInput ? z.strictObject(spec.input) : z.object(spec.input)
  const strictOutput = spec.output && z.strictObject(spec.output)
  const writes = spec.annotations.readOnlyHint !== true
  /** A success answer must be exactly what outputSchema promises: a client would reject anything else anyway. */
  const checked = (result: CallToolResult): CallToolResult => {
    if (!strictOutput || result.isError) return result
    const receipt = result.structuredContent
    // Durable retries may retain only an executed/deleted receipt, already allowed by publishedOutput.
    // Accept these exact content-free shapes; other successes still need every declared field below.
    if (receipt?.repeated === true && (Object.keys(receipt).length === 1 ||
      Object.keys(receipt).length === 2 && receipt.removed === true)) return result
    const { repeated: _repeated, ...own } = result.structuredContent ?? {}
    const verdict = strictOutput.safeParse(own)
    if (verdict.success) return result
    kit.ctx.logError(new Error(`MCP ${name}: the answer does not match outputSchema: ${JSON.stringify(verdict.error.issues)}`))
    return fail('Внутренняя ошибка сервера. Попробуйте ещё раз чуть позже.', { code: 'internal', category: 'internal', retryable: true })
  }
  const handler = (args: unknown) =>
    guard(kit.ctx, async () => {
      const parsed = schema.safeParse(args ?? {})
      if (!parsed.success) return invalidArguments(parsed.error, args ?? {})
      if (writes) {
        const wait = kit.ctx.limiter.take(kit.ctx.actor.id, kit.ctx.now().getTime())
        if (wait > 0) {
          return fail(`Слишком много изменений через нейросеть подряд. Повторите через ${Math.ceil(wait / 1000)} с.`, {
            code: 'throttled',
            category: 'rate_limit',
            retry_after_ms: wait,
          })
        }
      }
      return checked(await run(parsed.data))
    })
  server.registerTool(
    name,
    {
      title: spec.title,
      description: spec.description,
      inputSchema: spec.strictInput ? schema : spec.input,
      outputSchema: spec.output && publishedOutput(spec.output),
      annotations: spec.annotations,
      ...(spec.meta ? { _meta: spec.meta } : {}),
    },
    handler as never,
  )
}

/**
 * The SDK checks the arguments against inputSchema before the handler and answers in English («Input validation
 * error: …»). defineTool checks the same schema itself with Russian messages, so the SDK only hands them over.
 * Covered by the «Russian validation» test in mcp.test.ts: an SDK update that renames the method shows up there.
 */
export function acceptRawArguments(server: McpServer): void {
  ;(server as unknown as { validateToolInput: (tool: unknown, args: unknown) => Promise<unknown> }).validateToolInput = async (_tool, args) => args
}

// ---------- write limit ----------

/** Writes per person per minute through AI assistants. In memory: there is one server process. */
export class WriteLimiter {
  private readonly calls = new Map<string, number[]>()

  constructor(private readonly perMinute: number) {}

  /** 0 when the write may go ahead (it is counted), otherwise how long to wait, ms. */
  take(userId: string, now: number): number {
    const recent = (this.calls.get(userId) ?? []).filter((time) => now - time < 60_000)
    if (recent.length >= this.perMinute) {
      this.calls.set(userId, recent)
      return recent[0]! + 60_000 - now
    }
    recent.push(now)
    this.calls.set(userId, recent)
    return 0
  }
}

// ---------- safe retries ----------

export const requestIdField = z
  .string()
  .trim()
  .min(8)
  .max(100)
  .optional()
  .describe(
    'Технический ключ повтора (любая уникальная строка, например UUID). Повтор того же действия после обрыва — с тем же ключом: ' +
      'второй задачи или комментария не будет. Новое действие — новый ключ. У пользователя не спрашивать.',
  )

/**
 * Full responses replay within24h; later calls clear payload and return a content-free receipt until account removal.
 * Operational transactions mark execution atomically; errors after COMMIT never release an executed key.
 */
export async function once(kit: { ctx: Pick<McpContext, 'db' | 'actor'> }, tool: string, requestId: string | undefined, run: () => Promise<CallToolResult>, options: {
  receiptOnly?: boolean
  /** Full replay may reveal old task data; authorize the stored receipt, never the retry's arguments. */
  checkReplay?: (result: CallToolResult, taskIds: readonly string[], actor: Actor) => Promise<void>
} = {}): Promise<CallToolResult> {
  const { db, actor } = kit.ctx
  const execution = { userId: actor.id, key: requestId, via: actor.via }
  if (!requestId) return mcpExecution.run(execution, run)
  const mine = and(eq(mcpRequests.userId, actor.id), eq(mcpRequests.key, requestId))
  const replayGate: { verify?: () => Promise<void> } = {}
  const decision = await db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    const replayActor = await currentActor(tx, actor)
    await tx.update(mcpRequests).set({ result: executedReceipt() as Record<string, unknown>, executedAt: sql`coalesce(${mcpRequests.executedAt},${mcpRequests.createdAt})` })
      .where(and(eq(mcpRequests.userId, actor.id), isNull(mcpRequests.redactedAt), lt(mcpRequests.createdAt, sql`now() - interval '24 hours'`),
        sql`${mcpRequests.result} IS NOT NULL AND coalesce(${mcpRequests.result} #>> '{structuredContent,repeated}','false') <> 'true'`))
    const [claimed] = await tx.insert(mcpRequests).values({ userId: actor.id, key: requestId, tool }).onConflictDoNothing().returning()
    if (claimed) return { claimed: true, response: undefined }
    const [row] = await tx.select().from(mcpRequests).where(mine)
    if (row && row.tool !== tool) return { claimed: false, response: fail('Этот request_id уже использован для другого действия: возьмите новый.', { code: 'request_id_reused', category: 'validation', field: 'request_id' }) }
    if (!row || row.result === null && row.executedAt === null && row.redactedAt === null) {
      const unknown = !row || Date.now() - row.createdAt.getTime() >= 24 * 3_600_000
      return { claimed: false, response: fail('Этот запрос ещё выполняется или его результат неизвестен: проверьте задачи перед повтором.', {
        code: 'request_in_progress', category: 'conflict', ...(unknown ? { retryable: false } : { retry_after_ms: 2000 }),
      }) }
    }
    const safe = row.redactedAt ? { result: removedReceipt(), removed: true }
      : await sanitizeReceipt(tx, row.result as CallToolResult ?? executedReceipt(), row.taskIds)
    if (safe.removed && !row.redactedAt) await tx.update(mcpRequests).set({ result: safe.result as Record<string, unknown>, redactedAt: new Date() }).where(mine)
    const response = safe.result
    const receipt = response.structuredContent
    const contentFree = receipt?.repeated === true && (Object.keys(receipt).length === 1 ||
      Object.keys(receipt).length === 2 && receipt.removed === true)
    if (!safe.removed && !contentFree && options.checkReplay) {
      // Do not hold this transaction's pool connection while the read service opens its visibility snapshot.
      const checkReplay = options.checkReplay
      replayGate.verify = () => checkReplay(response, row.taskIds, replayActor)
    }
    return { claimed: false, response: { ...response,
      content: [{ type: 'text' as const, text: 'Повтор запроса: второй раз ничего не сделано.' }, ...response.content],
      structuredContent: { ...response.structuredContent, repeated: true } } }
  })
  if (!decision.claimed) {
    if (replayGate.verify) {
      try {
        await replayGate.verify()
      } catch {
        // A revoked scope or a failed read never permits disclosure or another mutation. Keep the execution key.
        return { ...executedReceipt(), content: [{ type: 'text', text: 'Действие выполнено раньше. Доступ к связанным данным сейчас не подтверждён; повторное действие не выполняется.' }] }
      }
    }
    return decision.response!
  }
  try {
    const result = await mcpExecution.run(execution, run)
    return await db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      const [row] = await tx.select().from(mcpRequests).where(mine)
      if (!row) return executedReceipt() // Never return a stale payload if the account/receipt disappeared.
      const safe = row.redactedAt ? { result: removedReceipt(), removed: true } : await sanitizeReceipt(tx, result, row.taskIds)
      if (result.isError && !row.executedAt && !row.redactedAt) {
        await tx.delete(mcpRequests).where(mine)
        return safe.removed ? fail('Задача удалена; действие не выполнено.', { code: 'not_found', category: 'not_found' }) : result
      }
      await tx.update(mcpRequests).set({ result: (options.receiptOnly || result.isError && !safe.removed ? executedReceipt() : safe.result) as Record<string, unknown>,
        executedAt: row.executedAt ?? new Date(), redactedAt: safe.removed ? row.redactedAt ?? new Date() : null }).where(mine)
      return safe.result
    })
  } catch (error) {
    const redacted = await db.transaction(async (tx) => {
      await lockStructure(tx, 'read')
      const [row] = await tx.select().from(mcpRequests).where(mine)
      if (row?.redactedAt) return true
      await tx.delete(mcpRequests).where(and(mine, isNull(mcpRequests.executedAt), isNull(mcpRequests.redactedAt)))
      return false
    })
    if (redacted) return removedReceipt()
    throw error
  }
}

/** Check every task named by the saved task response, including no-op replies without an EventLog marker. */
export const taskReplayGuard = (kit: Kit) => async (result: CallToolResult, taskIds: readonly string[], actor: Actor): Promise<void> => {
  const saved = z.object({ task: z.object({ id: z.uuid() }), subtasks: z.array(z.object({ id: z.uuid() })).optional() })
    .parse(result.structuredContent)
  const fresh = await currentActor(kit.ctx.db, actor)
  const ids = new Set([...taskIds, saved.task.id, ...(saved.subtasks ?? []).map(task => task.id)])
  for (const taskId of ids) await kit.ctx.services.tasks.details(fresh, taskId)
}

/** Comments and files may omit a task DTO; their execution marker still names the original task. */
export const contentReplayGuard = (kit: Kit) => async (result: CallToolResult, taskIds: readonly string[], actor: Actor): Promise<void> => {
  const saved = z.object({
    task: z.object({ id: z.uuid() }).optional(),
    comment: z.object({ task_id: z.uuid() }).optional(),
  }).parse(result.structuredContent)
  const ids = z.array(z.uuid()).nonempty().parse([
    ...taskIds,
    ...(saved.task ? [saved.task.id] : []),
    ...(saved.comment ? [saved.comment.task_id] : []),
  ])
  const fresh = await currentActor(kit.ctx.db, actor)
  for (const taskId of new Set(ids)) await kit.ctx.services.tasks.details(fresh, taskId)
}

// ---------- people ----------

export const fullName = (user: Pick<UserDto, 'firstName' | 'lastName'>) => `${user.firstName} ${user.lastName}`

const normalize = (value: string) => normalizeSearch(value).replace(/\s+/g, ' ').trim()

/** «я», «мне», «на меня»…: the signed-in person, never a guess by name. */
const SELF = new Set(['я', 'мне', 'меня', 'себе', 'себя', 'мной', 'на меня', 'для меня', 'me', 'myself', 'self'])
export const isSelf = (input: string) => SELF.has(normalize(input))

type PersonMatch = { ok: true; user: UserDto } | { ok: false; reason: 'unknown' | 'ambiguous'; candidates: UserDto[] }

/** An id from a candidate list, «Иван Петров», «петров иван», a login, or just a unique first or last name (ё = е). */
export function matchPerson(input: string, people: readonly UserDto[]): PersonMatch {
  const wanted = normalize(input)
  const words = wanted.split(' ')
  const pick = (found: UserDto[]): PersonMatch | null => {
    if (found.length === 1) return { ok: true, user: found[0]! }
    if (found.length > 1) return { ok: false, reason: 'ambiguous', candidates: found }
    return null
  }
  const full = (user: UserDto) => normalize(fullName(user))
  const reversed = (user: UserDto) => normalize(`${user.lastName} ${user.firstName}`)
  return (
    pick(people.filter((user) => user.id === input.trim())) ??
    pick(people.filter((user) => full(user) === wanted || reversed(user) === wanted || normalize(user.login) === wanted)) ??
    (words.length === 1
      ? pick(people.filter((user) => normalize(user.firstName) === wanted || normalize(user.lastName) === wanted))
      : null) ??
    // Several words that are part of one person's name (patronymic and the like are not stored).
    (words.length > 1
      ? pick(people.filter((user) => words.every((word) => full(user).split(' ').includes(word))))
      : null) ??
    { ok: false, reason: 'unknown', candidates: [] }
  )
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]!
}

/** Up to five people whose name looks like the input (a typo, «Ивану» for «Иван»), closest first. */
export function similarPeople(input: string, pool: readonly UserDto[], limit = 5): UserDto[] {
  const words = normalize(input).split(' ').filter((word) => word.length > 1)
  const scored = pool.map((user) => {
    const names = [user.firstName, user.lastName, user.login].map(normalize)
    const score = Math.min(...words.flatMap((word) => names.map((name) => distance(word, name))))
    const close = words.some((word) => names.some((name) => distance(word, name) <= Math.max(1, Math.floor(name.length / 3))))
    return { user, score, close }
  })
  return scored
    .filter((entry) => entry.close)
    .sort((a, b) => a.score - b.score || fullName(a.user).localeCompare(fullName(b.user), 'ru'))
    .slice(0, limit)
    .map((entry) => entry.user)
}

export interface PersonCandidate {
  id: string
  name: string
  job_title: string
}

export const toCandidate = (user: UserDto): PersonCandidate => ({ id: user.id, name: fullName(user), job_title: user.jobTitle })
/** Names for the text of an answer, with the id the assistant passes on once the person has chosen (claude.ai reads the text only). */
const candidateList = (users: readonly UserDto[]) => users.map((user) => `${fullName(user)} (${user.jobTitle}, id ${user.id})`).join(', ')

// ---------- the kit: directory, tasks as the assistant sees them ----------

export interface Directory {
  /** Full structure for policy evaluation only. Never serialize this in a tool response. */
  org?: Org
  divisions?: import('@task-manager/shared/model').DivisionDto[]
  units?: import('@task-manager/shared/model').DepartmentDto[]
  offices?: import('@task-manager/shared/model').OfficeDto[]
  /** Every active person (disabled ones are hidden from the assistant). */
  active: UserDto[]
  byId: Map<string, UserDto>
  tasks: Task[]
  me: UserDto
  canAssignTo: (user: UserDto) => boolean
}

const Counter = z.object({ done: z.number(), total: z.number() })

/** A task in tool answers (toDto); use it in outputSchema. */
export const TaskOut = z.strictObject({
  division_scope: z.enum(['unspecified', 'company', 'division']).optional(),
  division_id: z.string().nullable().optional(),
  division: z.string().nullable().optional(),
  id: z.string(),
  title: z.string(),
  description: z.string(),
  author: z.string(),
  responsible: z.string(),
  responsibles: z.array(z.string()).optional(),
  visibility: z.enum(['legacy', 'private', 'open']).optional(),
  audience_offices: z.array(z.string()).optional(),
  audience_units: z.array(z.string()).optional(),
  coexecutors: z.array(z.string()),
  // Optional only for durable responses saved before package22; every new toDto emits these fields.
  observers: z.array(z.strictObject({ id: z.string(), name: z.string() })).optional(),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(PRIORITIES),
  due_date: z.string(),
  due_time: z.string().nullable(),
  overdue: z.boolean(),
  declined: z.boolean(),
  decline_comment: z.string().nullable(),
  parent_id: z.string().nullable(),
  requires_document: z.boolean(),
  require_result_comment: z.boolean().optional(),
  result_comment: z.string().nullable().optional(),
  last_submitted_at: z.string().nullable().optional(),
  cancelled: z.boolean(),
  attachment_count: z.number(),
  checklist: Counter,
  subtasks: Counter,
  comment_count: z.number(),
  updated_at: z.string(),
  url: z.string(),
})
export type TaskDto = z.infer<typeof TaskOut>

/** A message of a task's chat in tool answers; use it in outputSchema. */
export const CommentOut = z.object({
  id: z.string(),
  task_id: z.string(),
  author: z.string(),
  text: z.string(),
  created_at: z.string(),
  edited_at: z.string().nullable(),
  /** «Claude», «ChatGPT» when written through an assistant. */
  via: z.string().nullable(),
  files: z.array(FileOut).describe('Файлы комментария с ID и источником, без ссылок на скачивание'),
})

/** The assistant (see assistantName in oauth-store.ts) whose files reach the tools through `openai/fileParams`. */
export const ASSISTANT_WITH_FILES = 'ChatGPT'

export const taskIdField = z.string().trim().min(1).describe('Идентификатор задачи из list_tasks (у пользователя не спрашивать)')

export function createKit(ctx: McpContext) {
  const { actor, services, now } = ctx

  async function load(): Promise<Directory> {
    const workspace = await services.tasks.workspace(actor)
    const org = workspace.tree?.rootId ? await loadOrg(ctx.db) : buildOrg(workspace.users)
    return {
      org,
      active: workspace.users.filter((user) => !user.disabled),
      divisions: workspace.divisions,
      units: workspace.units,
      offices: workspace.offices,
      byId: new Map(workspace.users.map((user) => [user.id, user])),
      tasks: workspace.tasks,
      me: workspace.me,
      canAssignTo: (user) => canAssign(actor, user.id, org),
    }
  }

  const nameOf = (dir: Directory, id: string) => {
    const user = dir.byId.get(id)
    return user ? fullName(user) : 'неизвестный'
  }

  /**
   * A person for filters, responsible and coexecutors from what the user said; failures are tool errors with
   * at most five similar names. `purpose` explains why someone outside `pool` may not be chosen.
   */
  function resolve(
    dir: Directory,
    input: string,
    pool: UserDto[],
    purpose: string,
    field = 'responsible',
  ): { user: UserDto } | { error: CallToolResult } {
    if (isSelf(input)) {
      if (pool.some((user) => user.id === dir.me.id)) return { user: dir.me }
      return { error: fail(`Вас самого здесь выбрать нельзя: ${purpose}.`, { code: 'not_allowed_person', category: 'forbidden', field }) }
    }
    const match = matchPerson(input, pool)
    if (match.ok) return { user: match.user }
    if (match.reason === 'ambiguous') {
      const shown = match.candidates.slice(0, 5)
      return {
        error: fail(
          `Имя «${input}» подходит нескольким сотрудникам: ${candidateList(shown)}. Спросите у пользователя, кого он имеет в виду, и передайте id выбранного.`,
          { code: 'ambiguous_person', category: 'validation', field, candidates: shown.map(toCandidate) },
        ),
      }
    }
    // Not among the pool: tell apart «does not exist» from «exists but may not be chosen».
    const anywhere = matchPerson(input, dir.active)
    if (anywhere.ok) {
      return {
        error: fail(`${fullName(anywhere.user)} — ${purpose}. Спросите у пользователя, кого выбрать.`, {
          code: 'not_allowed_person',
          category: 'forbidden',
          field,
        }),
      }
    }
    const similar = similarPeople(input, pool)
    const hint = similar.length
      ? `Похожие: ${candidateList(similar)}. Спросите у пользователя, кого он имеет в виду.`
      : 'Спросите у пользователя имя и фамилию сотрудника (список — list_people).'
    return {
      error: fail(`Сотрудник «${input}» не найден. ${hint}`, {
        code: 'unknown_person',
        category: 'validation',
        field,
        candidates: similar.map(toCandidate),
      }),
    }
  }

  const dueText = (task: Pick<Task, 'dueDate' | 'dueTime'>) => (task.dueTime ? `${task.dueDate} ${task.dueTime}` : task.dueDate)
  const taskUrl = (taskId: string) => taskLink(ctx.publicUrl, taskId)
  /** Opens the task on its files, where the person presses «Прикрепить» (the way to add a file from claude.ai). */
  const attachUrl = (taskId: string) => attachLink(ctx.publicUrl, taskId)
  /** attach_file exists only for the ChatGPT connection (the client name is the same one that names it in the history). */
  const canAttachFiles = ctx.actor.via === ASSISTANT_WITH_FILES

  /** One line about a task for the text answer. */
  function describe(dir: Directory, task: Task): string {
    const overdue = isOverdue(task, now()) ? ', ПРОСРОЧЕНА' : ''
    const declined = task.declinedAt ? ', ответственный отказался' : ''
    const cancelled = task.cancelled ? ', отменена' : ''
    const document = task.requiresDocument ? (task.attachmentCount > 0 ? ', документ приложен' : ', нужен документ — не приложен') : ''
    return (
      `${task.id} «${task.title}» — ${responsibleIdsOf(task).map(id => nameOf(dir, id)).join(', ')}, срок ${dueText(task)}, ` +
      `статус: ${TASK_STATUS_LABELS[task.status]}${cancelled}, приоритет: ${PRIORITY_LABELS[task.priority]}${overdue}${declined}${document}`
    )
  }

  function toDto(dir: Directory, task: Task): TaskDto {
    return {
      division_scope: task.divisionScope,
      division_id: task.divisionId,
      division: task.divisionScope === 'company' ? 'Общая задача компании' : task.divisionId ? dir.divisions?.find(item => item.id === task.divisionId)?.name ?? null : null,
      id: task.id,
      title: task.title,
      description: task.description,
      author: nameOf(dir, task.authorId),
      responsible: nameOf(dir, task.responsibleId),
      responsibles: responsibleIdsOf(task).map(id => nameOf(dir, id)), visibility: task.visibility,
      audience_offices: task.audienceOfficeIds?.map(id => dir.offices?.find(o => o.id === id)?.name ?? 'Офис'),
      audience_units: task.audienceUnitIds?.map(id => dir.units?.find(u => u.id === id)?.name ?? 'Отдел'),
      coexecutors: task.coexecutorIds.map((id) => nameOf(dir, id)),
      observers: (task.observerIds ?? []).map((id) => ({ id, name: nameOf(dir, id) })),
      status: task.status,
      priority: task.priority,
      due_date: task.dueDate,
      due_time: task.dueTime,
      overdue: isOverdue(task, now()),
      declined: task.declinedAt !== null,
      decline_comment: task.declineComment,
      parent_id: task.parentId,
      requires_document: task.requiresDocument,
      require_result_comment: task.requireResultComment ?? false,
      result_comment: task.resultComment ?? null,
      last_submitted_at: task.lastSubmittedAt ?? null,
      cancelled: task.cancelled,
      attachment_count: task.attachmentCount,
      checklist: task.checklist,
      subtasks: task.subtasks,
      comment_count: task.commentCount,
      updated_at: task.updatedAt,
      url: taskUrl(task.id),
    }
  }

  return { ctx, load, nameOf, resolve, dueText, taskUrl, attachUrl, canAttachFiles, describe, toDto }
}

export type Kit = ReturnType<typeof createKit>
