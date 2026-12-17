import { randomUUID } from 'node:crypto'
import fastifyCookie from '@fastify/cookie'
import fastifyStatic from '@fastify/static'
import Fastify, { type FastifyInstance } from 'fastify'
import pino from 'pino'
import type { Config } from './config'
import type { Db } from './db/client'
import { installErrorHandler } from './http/errors'
import { DailyLogFile } from './http/log-file'
import { errorSerializer, logMethod, QuietLog, requestSerializer } from './http/request-log'
import { LogBudget, REQUEST_ID_HEADER, ServerObservability } from './http/observability'
import { installSecurityHeaders } from './http/security-headers'
import { installSessionAuth } from './http/session'
import { mcpPlugin } from './mcp/plugin'
import { adminRoutes } from './modules/admin/routes'
import { attachmentRoutes } from './modules/attachments/routes'
import { authRoutes } from './modules/auth/routes'
import { passwordRecoveryRoutes } from './modules/auth/password-recovery-routes'
import { emailRoutes } from './modules/email/routes'
import { createEmailTransport, type EmailTransport } from './modules/email/transport'
import { chatRoutes } from './modules/chats/routes'
import { companySettingsRoutes } from './modules/company-settings/routes'
import { diagnosticsRoutes } from './modules/diagnostics/routes'
import { dailyReportRoutes } from './modules/daily-reports/routes'
import { employeeTaskRoutes } from './modules/employee-tasks/routes'
import { featureRoutes } from './modules/features/routes'
import { Notifier } from './modules/notifications/dispatcher'
import { notificationRoutes } from './modules/notifications/routes'
import { onboardingRoutes } from './modules/onboarding/routes'
import { ownershipRoutes } from './modules/ownership/routes'
import { peopleRoutes } from './modules/people/routes'
import { Scheduler } from './modules/notifications/scheduler'
import { pulseRoutes } from './modules/pulse/routes'
import { pushRoutes } from './modules/push/routes'
import { ratingRoutes } from './modules/rating/routes'
import { taskRoutes } from './modules/tasks/routes'
import { taskReminderRoutes } from './modules/task-reminders/routes'
import { structureRoutes } from './modules/structure/routes'
import { telegramPlugin } from './modules/telegram'

// The system must never show up in search results, so every response says so.
const NO_INDEX = 'noindex, nofollow, noarchive'

export interface AppDeps {
  /** Without a database the API modules are not mounted (static demo, health). */
  db?: Db
  /** Tests inject a local capture transport. null explicitly disables SMTP even when environment settings exist. */
  emailTransport?: EmailTransport | null
  /** Run the minute ticker (reminders, overdue, digest). main.ts turns it on; tests drive Scheduler directly. */
  schedule?: boolean
  /**
   * Production: log to a file a day in this folder (server-YYYY-MM-DD.log, kept 14 days; http/log-file.ts) as well as stdout, so the
   * reason of a crash outlives the console window.
   */
  logDir?: string
  /** Where the lines go instead of stdout and the files, so a test can read them. Logging is on with it even under NODE_ENV=test. */
  logStream?: { write(line: string): void }
  /** Explicit override for targeted tests; production collects fixed-size minute summaries by default. */
  observability?: boolean
}

function loggerOptions(config: Config, stream: AppDeps['logStream'], budget: LogBudget) {
  if (!stream && config.NODE_ENV === 'test') return false
  // Neither an address nor the values of a failed query reach the log (http/request-log.ts).
  const serializers = { req: requestSerializer, err: errorSerializer }
  return { level: config.NODE_ENV === 'development' ? 'debug' : 'info', serializers, hooks: {
    logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void, level: number) {
      if (budget.take(level, args[1] === 'server minute')) logMethod.call(this, args, method)
    },
  }, ...(stream && { stream }) }
}

export function buildApp(config: Config, deps: AppDeps = {}): FastifyInstance {
  const logBudget = new LogBudget()
  const logFile = config.NODE_ENV === 'production' && deps.logDir && !deps.logStream ? new DailyLogFile(deps.logDir) : undefined
  // Both written synchronously, not through a transport thread: the line logged right before an exit must land.
  const stream = logFile ? pino.multistream([{ stream: pino.destination({ dest: 1, sync: true }) }, { stream: logFile }]) : deps.logStream
  const app = Fastify({
    logger: loggerOptions(config, stream, logBudget),
    // A client header is diagnostic context, never the authoritative request id.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // Only what someone has to look at, and never an address (it carries tokens): see QuietLog.
    logController: new QuietLog({ every: config.NODE_ENV === 'development' }),
    // In production the app sits behind exactly one proxy (Railway / Caddy). Trusting one hop takes the
    // client IP from the address that proxy appended, so a client-sent X-Forwarded-For can't spoof it.
    // Trust only hop 0 (the proxy that connected to us), i.e. one hop; outside production trust nothing.
    trustProxy: (_address: string, hop: number) => config.NODE_ENV === 'production' && hop === 0,
  })
  // Registered first, so it runs last: what the other close hooks log still lands.
  if (logFile) app.addHook('onClose', () => logFile.close())

  if (deps.observability ?? config.NODE_ENV === 'production') {
    // Drizzle's runtime handle retains its pg.Pool; reading its counters does not query the DB.
    const pool = (deps.db as (Db & { $client?: { totalCount: number; idleCount: number; waitingCount: number } }) | undefined)?.$client
    const observability = new ServerObservability(app, logBudget, Date.now, pool, logFile)
    app.decorate('observability', observability)
    observability.install()
  }

  installErrorHandler(app)
  installSecurityHeaders(app, config)
  app.register(fastifyCookie)

  app.addHook('onSend', async (request, reply) => {
    reply.header('X-Robots-Tag', NO_INDEX)
    reply.header(REQUEST_ID_HEADER, request.id)
  })

  app.get('/robots.txt', async (_request, reply) => {
    reply.type('text/plain; charset=utf-8')
    return 'User-agent: *\nDisallow: /\n'
  })

  app.get('/api/health', async () => ({ status: 'ok' }))

  // The way back past a check page that answered instead of the server (a tunnel's, proxy's or CDN's): the app's «Открыть страницу
  // проверки» comes here past its service worker, the browser shows that page, and once it lets the browser through, this sends
  // it home. No sign-in needed, and always home whatever the query says: no open redirect.
  app.get('/api/reopen', async (_request, reply) => reply.header('Cache-Control', 'no-store').redirect('/'))

  if (deps.db) {
    const db = deps.db
    const notifier = new Notifier(db, config, app.log)
    const modules = { prefix: '/api', db, config, notifier }
    installSessionAuth(app, db)
    app.register(authRoutes, modules)
    app.register(ownershipRoutes, modules)
    const emailTransport = deps.emailTransport !== undefined ? deps.emailTransport : createEmailTransport(config)
    app.register(emailRoutes, { ...modules, emailTransport })
    app.register(passwordRecoveryRoutes, { ...modules, emailTransport })
    app.register(taskRoutes, modules)
    app.register(taskReminderRoutes, modules)
    app.register(dailyReportRoutes, modules)
    app.register(chatRoutes, modules)
    app.register(attachmentRoutes, modules)
    app.register(pushRoutes, modules)
    app.register(notificationRoutes, modules)
    app.register(peopleRoutes, modules)
    app.register(employeeTaskRoutes, modules)
    app.register(companySettingsRoutes, modules)
    app.register(adminRoutes, modules)
    app.register(structureRoutes, modules)
    app.register(ratingRoutes, modules)
    app.register(featureRoutes, modules)
    app.register(onboardingRoutes, modules)
    app.register(diagnosticsRoutes, modules)
    app.register(pulseRoutes, modules)
    // Its own routes, and on onReady it decides whether this process reads the bot's messages (TELEGRAM_POLLING).
    app.register(telegramPlugin, modules)
    // MCP and its OAuth server live at the root: /mcp, /.well-known/*, /oauth/*.
    app.register(mcpPlugin, { db, config, notifier })

    if (deps.schedule) {
      const scheduler = new Scheduler(db, config, notifier, { log: app.log })
      app.addHook('onReady', async () => scheduler.start())
      app.addHook('onClose', async () => scheduler.stop())
    }
  }

  // One origin for the app and the API: the server hands out the built web app.
  if (config.WEB_DIST) {
    app.register(fastifyStatic, { root: config.WEB_DIST, index: 'index.html' })
    app.setNotFoundHandler((request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) return reply.sendFile('index.html')
      return reply.code(404).send({ error: 'not_found' })
    })
  }

  return app
}
