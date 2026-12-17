import { fileURLToPath } from 'node:url'
import { buildApp } from './app'
import { loadConfig, productionProblems } from './config'
import { createDb, logPoolErrors } from './db/client'

/** apps/server/logs/: server-YYYY-MM-DD.log, a file a day (http/log-file.ts) */
const LOG_DIR = fileURLToPath(new URL('../logs', import.meta.url))

const config = loadConfig()
const missing = productionProblems(config)
if (missing.length > 0) throw new Error(`Not ready for production:\n- ${missing.join('\n- ')}`)
const database = config.DATABASE_URL ? createDb(config.DATABASE_URL) : undefined
const app = buildApp(config, {
  db: database?.db,
  schedule: true,
  logDir: config.NODE_ENV === 'production' ? LOG_DIR : undefined,
})
if (database) {
  logPoolErrors(database.pool, app.log)
  app.addHook('onClose', database.close)
}

// Whatever still escapes is written down before the process goes: after a crash the log is all there is.
process.on('uncaughtException', (error) => {
  app.log.fatal({ err: error }, 'uncaughtException')
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  app.log.fatal({ err: reason }, 'unhandledRejection')
  process.exit(1)
})

try {
  await app.listen({ host: config.HOST, port: config.PORT })
} catch (error) {
  app.log.error(error)
  process.exit(1)
}
