import { randomUUID } from 'node:crypto'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { FastifyInstance, FastifyRequest } from 'fastify'

export const REQUEST_ID_HEADER = 'X-Request-Id'
const ID = /^[a-zA-Z0-9_-]{8,64}$/
export const clientRunId = (value: unknown): string | undefined => typeof value === 'string' && ID.test(value) ? value : undefined

/** All non-fatal application lines share this budget; aggregates have a reserved single line per minute. */
export class LogBudget {
  private normalTokens = 80
  private errorTokens = 40
  private updated: number
  private suppressed = 0
  constructor(private readonly now: () => number = Date.now) { this.updated = now() }
  take(level: number, summary = false): boolean {
    if (level >= 60 || summary) return true
    const time = this.now()
    const refill = Math.max(0, time - this.updated) / 1000
    this.normalTokens = Math.min(80, this.normalTokens + refill)
    this.errorTokens = Math.min(40, this.errorTokens + refill)
    this.updated = time
    // Routine diagnostics cannot consume the warn/error reserve during a network incident.
    const high = level >= 40
    if ((high ? this.errorTokens : this.normalTokens) < 1) { this.suppressed++; return false }
    if (high) this.errorTokens--
    else this.normalTokens--
    return true
  }
  drain(): number { const count = this.suppressed; this.suppressed = 0; return count }
}

export type WsCloseReason = 'peer' | 'transport' | 'heartbeat-timeout' | 'buffer-limit' | 'session-ended' | 'rights-check-error' | 'server-error'
export interface SocketObservation {
  sent(bytes: number): void
  reason(reason: WsCloseReason): void
  close(code: number): void
}
interface HttpBucket {
  route: string; method: string; status: number; outcome: 'completed' | 'aborted' | 'timeout'
  count: number; totalMs: number; maxMs: number; slow: number; responseBytes: number; unknownBytes: number
}
interface RequestState { started: number; done: boolean }
interface PoolCounts { totalCount: number; idleCount: number; waitingCount: number }
interface ActorMinute {
  actorId: string; role: string; workspace: number; attention: number; unread: number
  wsOpened: number; shortWS: number; totalMs: number; responseBytes: number; errors: number
}

/** Fixed-size route buckets plus a capped table of server-authenticated accounts. No URL, IP or runId cardinality. */
export class ServerObservability {
  private readonly http = new Map<string, HttpBucket>()
  private readonly requests = new WeakMap<FastifyRequest, RequestState>()
  private readonly wsClosed: Record<WsCloseReason, number> = {
    peer: 0, transport: 0, 'heartbeat-timeout': 0, 'buffer-limit': 0, 'session-ended': 0, 'rights-check-error': 0, 'server-error': 0,
  }
  private timer?: ReturnType<typeof setInterval>
  private delay?: ReturnType<typeof monitorEventLoopDelay>
  private since: number
  private inflight = 0
  private peak = 0
  private wsActive = 0
  private wsOpened = 0
  private wsShort = 0
  private wsFrames = 0
  private wsBytes = 0
  private wsSamples = 0
  private wsSamplesDropped = 0
  private heartbeatErrors = 0
  private readonly outcomes = { completed: 0, aborted: 0, timeout: 0 }
  private readonly actors = new Map<string, ActorMinute>()
  private actorEventsOverflow = 0

  constructor(private readonly app: FastifyInstance, private readonly budget: LogBudget, private readonly now: () => number = Date.now,
    private readonly pool?: PoolCounts, private readonly logFile?: { readonly droppedLines: number }) {
    this.since = now()
  }

  install(): void {
    this.app.addHook('onRequest', async (request, reply) => {
      this.requests.set(request, { started: this.now(), done: false })
      this.peak = Math.max(this.peak, ++this.inflight)
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) this.completed(request, 0, 'aborted')
      })
    })
    this.app.addHook('onResponse', async (request, reply) => {
      const length = Number(reply.getHeader('content-length'))
      this.completed(request, reply.statusCode, 'completed', Number.isSafeInteger(length) && length >= 0 ? length : undefined)
    })
    this.app.addHook('onRequestAbort', async (request) => this.completed(request, 0, 'aborted'))
    this.app.addHook('onTimeout', async (request) => this.completed(request, 0, 'timeout'))
    this.app.addHook('onReady', async () => {
      this.delay = monitorEventLoopDelay({ resolution: 50 })
      this.delay.enable()
      this.timer = setInterval(() => this.flush(), 60_000)
      this.timer.unref()
    })
    this.app.addHook('onClose', async () => {
      if (this.timer) clearInterval(this.timer)
      this.delay?.disable()
      this.flush()
    })
  }

  private completed(request: FastifyRequest, status: number, outcome: HttpBucket['outcome'], responseBytes?: number): void {
    const state = this.requests.get(request)
    if (!state || state.done) return
    state.done = true
    this.outcomes[outcome]++
    this.inflight = Math.max(0, this.inflight - 1)
    const ms = Math.max(0, this.now() - state.started)
    // Only framework-declared route templates. Unknown routes have one common bucket.
    let route = request.routeOptions.url ?? 'unmatched'
    let method = request.method
    if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) method = 'OTHER'
    let key = `${method}|${route}|${status}|${outcome}`
    if (!this.http.has(key) && this.http.size >= 63) { route = 'overflow'; method = 'OTHER'; key = 'overflow' }
    const bucket = this.http.get(key) ?? { route, method, status: key === 'overflow' ? 0 : status, outcome, count: 0, totalMs: 0, maxMs: 0, slow: 0, responseBytes: 0, unknownBytes: 0 }
    bucket.count++; bucket.totalMs += ms; bucket.maxMs = Math.max(bucket.maxMs, ms)
    if (responseBytes === undefined) bucket.unknownBytes++
    else bucket.responseBytes += responseBytes
    if (ms >= 1000) bucket.slow++
    this.http.set(key, bucket)
    const expensive = request.method === 'GET' ? this.expensiveRoute(request.routeOptions.url) : undefined
    if (expensive && request.actor) {
      const actor = this.actor(request.actor.id, request.actor.role)
      if (actor) {
        actor[expensive]++; actor.totalMs += ms; actor.responseBytes += responseBytes ?? 0
        if (outcome !== 'completed' || status >= 400) actor.errors++
      }
    }
  }

  private expensiveRoute(route?: string): 'workspace' | 'attention' | 'unread' | undefined {
    if (route === '/api/workspace') return 'workspace'
    if (route === '/api/tasks/attention' || route === '/api/tasks/attention/summary' || route === '/api/tasks/:id/attention') return 'attention'
    if (route === '/api/chats/unread' || route === '/api/notifications/unread') return 'unread'
    return undefined
  }

  private actor(actorId?: string, role?: string): ActorMinute | undefined {
    if (!actorId || !role) return undefined
    let actor = this.actors.get(actorId)
    if (!actor) {
      if (this.actors.size >= 128) { this.actorEventsOverflow++; return undefined }
      actor = { actorId, role, workspace: 0, attention: 0, unread: 0, wsOpened: 0, shortWS: 0, totalMs: 0, responseBytes: 0, errors: 0 }
      this.actors.set(actorId, actor)
    }
    actor.role = role
    return actor
  }

  wsUpgraded(request: FastifyRequest): void { this.completed(request, 101, 'completed') }

  wsOpen(fields: { requestId: string; runId?: string; protocol: number; actorId?: string; role?: string }): SocketObservation {
    const connectionId = randomUUID()
    const started = this.now()
    this.wsActive++; this.wsOpened++
    const account = this.actor(fields.actorId, fields.role)
    if (account) account.wsOpened++
    this.sample({ event: 'ws.open', connectionId, ...fields })
    let closed = false
    let reason: WsCloseReason = 'peer'
    return {
      sent: (bytes) => { this.wsFrames++; this.wsBytes += bytes },
      reason: (next) => { reason = next },
      close: (code) => {
        if (closed) return
        closed = true
        const lifetimeMs = Math.max(0, this.now() - started)
        const finalReason = reason === 'peer' && code === 1006 ? 'transport' : reason
        this.wsActive = Math.max(0, this.wsActive - 1)
        this.wsClosed[finalReason]++
        if (lifetimeMs < 5000) {
          this.wsShort++
          const actor = this.actor(fields.actorId, fields.role)
          if (actor) actor.shortWS++
        }
        this.sample({ event: 'ws.close', connectionId, ...fields, code, reason: finalReason, lifetimeMs })
      },
    }
  }

  wsCheckError(): void { this.heartbeatErrors++ }

  private sample(fields: object): void {
    if (this.wsSamples >= 20) { this.wsSamplesDropped++; return }
    this.wsSamples++
    this.app.log.info(fields, 'websocket lifecycle')
  }

  flush(): void {
    const until = this.now()
    const memory = process.memoryUsage()
    const pool = this.pool
    this.app.log.info({
      from: this.since, until, elapsedMs: Math.max(0, until - this.since),
      http: [...this.http.values()], outcomes: { ...this.outcomes }, inflight: this.inflight, peak: this.peak,
      accounts: { scope: 'account-all-clients', tracked: this.actors.size, eventsOverflow: this.actorEventsOverflow,
        anomalous: [...this.actors.values()].filter((actor) => actor.workspace > 6 || actor.attention > 30 || actor.unread > 30 || actor.shortWS >= 5) },
      ws: { active: this.wsActive, opened: this.wsOpened, closed: { ...this.wsClosed }, short: this.wsShort, frames: this.wsFrames, bytes: this.wsBytes,
        samplesDropped: this.wsSamplesDropped, checkErrors: this.heartbeatErrors },
      runtime: { rss: memory.rss, heapUsed: memory.heapUsed,
        eventLoopP99Ms: this.delay && this.delay.count > 0 ? Math.round(this.delay.percentile(99) / 1e6 * 10) / 10 : 0,
        eventLoopMaxMs: this.delay && this.delay.count > 0 ? Math.round(this.delay.max / 1e6 * 10) / 10 : 0,
        ...(pool && { pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } }) },
      logLinesSuppressed: this.budget.drain(),
      fileLinesDropped: this.logFile?.droppedLines ?? 0,
    }, 'server minute')
    this.since = until; this.http.clear(); this.peak = this.inflight
    this.actors.clear(); this.actorEventsOverflow = 0
    this.outcomes.completed = this.outcomes.aborted = this.outcomes.timeout = 0
    for (const reason of Object.keys(this.wsClosed) as WsCloseReason[]) this.wsClosed[reason] = 0
    this.wsOpened = this.wsShort = this.wsFrames = this.wsBytes = this.wsSamples = this.wsSamplesDropped = this.heartbeatErrors = 0
    this.delay?.reset()
  }
}

declare module 'fastify' {
  interface FastifyInstance { observability?: ServerObservability }
}
