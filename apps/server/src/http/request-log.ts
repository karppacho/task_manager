import { LogController, type FastifyReply, type FastifyRequest } from 'fastify'
import pino from 'pino'
import { clientRunId } from './observability'

/** A request that takes this long (ms) or longer is worth a line in the log. */
export const SLOW_REQUEST_MS = 1000

export interface QuietLogOptions {
  /** Development: a line for every finished request, not only for the ones to look at. */
  every?: boolean
  /** Threshold in ms; SLOW_REQUEST_MS unless a test needs a shorter one. */
  slowMs?: number
}

/**
 * What the server's log says about a request: the method, the route as it was declared (`/api/invites/:token`), the status and the
 * time. Never the address that came in: it carries secrets. Invitation and «Новый пароль» links hold their token in the path, the
 * OAuth server hands codes out in the query, the search puts the typed words there. Headers and bodies are never written either.
 *
 * Production writes only what someone has to look at: answers 5xx, responses that failed on the way, requests slower than
 * SLOW_REQUEST_MS (the error itself is logged by http/errors.ts under the same `reqId`). The line when a request comes in says nothing
 * that the finished one does not; a miss («route not found») is no news. Fastify's own versions of both print the address.
 */
export class QuietLog extends LogController {
  private readonly every: boolean
  private readonly slowMs: number

  constructor({ every = false, slowMs = SLOW_REQUEST_MS }: QuietLogOptions = {}) {
    super()
    this.every = every
    this.slowMs = slowMs
  }

  override incomingRequest(): void {}

  override routeNotFound(): void {}

  override requestCompleted(error: Error | null | undefined, request: FastifyRequest, reply: FastifyReply): void {
    const fields = requestFields(request, reply)
    if (error || fields.statusCode >= 500) reply.log.error({ ...fields, err: error ?? undefined }, 'request failed')
    else if (fields.responseTime >= this.slowMs) reply.log.warn(fields, 'slow request')
    else if (this.every) reply.log.info(fields, 'request completed')
  }

  /** Reached only by an error that the app's own handler (http/errors.ts) did not answer; 4xx are the client's business. */
  override defaultErrorLog(error: Error, _request: FastifyRequest, reply: FastifyReply): void {
    if (reply.statusCode >= 500) reply.log.error({ err: error }, error?.message)
  }

  override writeHeadError(error: Error, request: FastifyRequest, reply: FastifyReply): void {
    reply.log.warn({ ...requestFields(request, reply), err: error }, error?.message)
  }

  /** A person who closes a download is no error. */
  override streamError(error: Error & { code?: string }, _request: FastifyRequest, reply: FastifyReply): void {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') reply.log.warn({ err: error }, 'response terminated with an error with headers already sent')
  }
}

function requestFields(request: FastifyRequest, reply: FastifyReply) {
  const runId = clientRunId(request.headers['x-tm-page-run'])
  return {
    method: request.method,
    // Absent when no route matched.
    route: request.routeOptions?.url,
    statusCode: reply.statusCode,
    responseTime: Math.round(reply.elapsedTime * 10) / 10,
    ...(runId && { runId }),
  }
}

/**
 * The `req` serializer of the logger. QuietLog never logs a whole request; should a plugin or a later `{ req: request }` do it,
 * the line gets the route, not the address (Fastify's own serializer writes `url`, the host and the client's IP).
 */
export const requestSerializer = (request: FastifyRequest) => ({ method: request.method, route: request.routeOptions?.url })

/** The values of a failed query in Drizzle's message and stack: from «params: » to the end of the message. */
const QUERY_VALUES = /\nparams: [\s\S]*?(?=\n {4}at |$)/

/**
 * The `err` serializer: pino's own, without the values of a failed query. Drizzle's DrizzleQueryError carries them in its message, its
 * stack and `params` — a password hash, the text of a message, a name. Its SQL, with $1 and $2 in their places, tells what failed.
 */
export function errorSerializer(error: Error): ReturnType<typeof pino.stdSerializers.err> {
  return withoutQueryValues(pino.stdSerializers.err(error))
}

/** @fastify/websocket's line about a websocket opened at an address that takes none: it writes the address, query and all. */
export const STRAY_WEBSOCKET = 'closed incoming websocket connection for path with no websocket handler'

/**
 * pino's hook before a line is made (`hooks.logMethod`): the text of the line goes without the values of a failed query too. An error
 * logged alone gets its own message as that text, so it is given one already cleaned; the error itself goes to errorSerializer. The
 * websocket plugin's stray-socket line loses its `path` (an invitation's token could be there).
 */
export function logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void): void {
  const [first] = args
  let given = args.length === 1 && first instanceof Error ? [first, first.message] : args
  if (given[1] === STRAY_WEBSOCKET && typeof given[0] === 'object' && given[0] !== null) {
    const { path: _address, ...rest } = given[0] as Record<string, unknown>
    given = [rest, ...given.slice(1)]
  }
  method.apply(this, given.map((arg) => (typeof arg === 'string' ? arg.replace(QUERY_VALUES, '') : arg)))
}

function withoutQueryValues<T extends Record<string, unknown>>(serialized: T): T {
  const { params: _values, ...rest } = serialized as Record<string, unknown>
  for (const key of ['message', 'stack'] as const) {
    const text = rest[key]
    if (typeof text === 'string') rest[key] = text.replace(QUERY_VALUES, '')
  }
  if (rest.cause && typeof rest.cause === 'object') rest.cause = withoutQueryValues(rest.cause as Record<string, unknown>)
  return rest as T
}
