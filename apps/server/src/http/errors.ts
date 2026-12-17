import { AUTH_NOT_EXECUTED_HEADER, type ApiError, type ApiErrorCode } from '@task-manager/shared/model'
import type { FastifyInstance } from 'fastify'
import { ZodError } from 'zod'

/** Throw from a route to answer with an ApiError body (see packages/shared/src/model/api.ts). */
export class ApiHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiError,
  ) {
    super(body.message ?? body.error)
  }
}

export function apiError(status: number, error: ApiErrorCode, extra: Omit<ApiError, 'error'> = {}): ApiHttpError {
  return new ApiHttpError(status, { error, ...extra })
}

// Mark the exact guard error, never the request: a caught guard must not mark a later domain error as safe to retry.
const missingSessionErrors = new WeakSet<ApiHttpError>()

export function missingSessionError(): ApiHttpError {
  const error = apiError(401, 'unauthorized')
  missingSessionErrors.add(error)
  return error
}

const CLIENT_ERROR_MESSAGES: Record<number, string> = {
  413: 'Слишком большой запрос',
  415: 'Неподдерживаемый формат запроса',
}

// Postgres refuses some characters in text outright: NUL (SQLSTATE 22021) and ones the encoding cannot hold (22P05).
// Whichever field carried one, that is the client's mistake, not a server failure. Drizzle wraps the driver error in `cause`.
const BAD_TEXT_STATES = new Set(['22021', '22P05'])

function sqlState(error: unknown): unknown {
  const e = error as { code?: unknown; cause?: { code?: unknown } }
  return e.cause?.code ?? e.code
}

export function installErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiHttpError) {
      if (missingSessionErrors.has(error)) reply.header(AUTH_NOT_EXECUTED_HEADER, '1')
      return reply.code(error.status).send(error.body)
    }
    // Schemas are parsed with zod inside handlers: Input.parse(request.body).
    if (error instanceof ZodError) return reply.code(400).send({ error: 'validation', details: error.issues } satisfies ApiError)
    if (BAD_TEXT_STATES.has(sqlState(error) as string)) {
      request.log.debug({ err: error }, 'text the database refuses')
      return reply.code(400).send({ error: 'validation', message: 'В тексте есть недопустимый символ' } satisfies ApiError)
    }
    const status = typeof (error as { statusCode?: unknown }).statusCode === 'number' ? (error as { statusCode: number }).statusCode : 500
    // Fastify's own client errors (malformed JSON, body too large, ...): a generic text for the client,
    // the internal message only in the log.
    if (status < 500) {
      request.log.debug({ err: error }, 'client error')
      const message = CLIENT_ERROR_MESSAGES[status] ?? 'Некорректный запрос'
      return reply.code(status).send({ error: 'validation', message } satisfies ApiError)
    }
    request.log.error(error)
    return reply.code(500).send({ error: 'internal' } satisfies ApiError)
  })
}
