import type { Config } from '../config'
import type { Db } from '../db/client'
import type { Notifier } from './notifications/dispatcher'

/** Options every API module plugin receives (registered under the /api prefix). */
export interface ModuleOptions {
  db: Db
  config: Config
  /** Announces new notifications after a commit and sends their pushes. */
  notifier: Notifier
}
