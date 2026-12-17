// Flags of the three load commands (docs/load-testing.md) and the rules that keep them off the wrong database and within what
// the check machine bears. Pure: the commands (seed.ts, run.ts, measure.ts) only call these.
import { parseArgs } from 'node:util'

/**
 * What the commands refuse to go beyond without --full. The check machine (a Core i3, Docker shared with other checks) slows
 * everything down under a full load; the full mode — 100 clients, 20 000 tasks — is run on purpose, on a free machine.
 */
export const LIGHT_LIMITS = { tasks: 10_000, clients: 10, seconds: 60 } as const

export const DEFAULTS = {
  tasks: 10_000,
  /** Employees besides the owner. */
  people: 100,
  months: 12,
  clients: 10,
  seconds: 60,
  /** The owner's login: the first client, whose directory tells who the others are. */
  owner: 'owner',
  /** Requests in a row per address in load:measure. */
  runs: 20,
} as const

export const MIN_PEOPLE = 3

/** A wrong flag or a refusal: its text is printed as it is, the exit code is 1. */
export class UsageError extends Error {}

/** Databases the seed may fill: the throwaway ones of the checks (tasks_check_q…) and of the load (tasks_load…). Never the stand's. */
const LOAD_DATABASE = /^(tasks_check_q|tasks_load)[a-z0-9_]*$/

/** The name of the database in DATABASE_URL, if it is one the seed may fill; otherwise a refusal. */
export function loadDatabaseName(url: string | undefined): string {
  if (!url) throw new UsageError('DATABASE_URL не задан. Пример: postgres://tasks:dev@127.0.0.1:5433/tasks_check_qload')
  let name: string
  try {
    name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''))
  } catch {
    throw new UsageError('DATABASE_URL не похож на адрес базы (postgres://пользователь:пароль@хост:порт/имя)')
  }
  if (!LOAD_DATABASE.test(name)) {
    throw new UsageError(
      `Отказ: база «${name}» — не нагрузочная. Посев пишет в базы tasks_check_q* и tasks_load* (защита от базы стенда); создайте свою.`,
    )
  }
  return name
}

const spaced = (value: number) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')

function whole(name: string, raw: string | undefined, fallback: number, min = 1): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new UsageError(`--${name}: нужно целое число, а не «${raw}»`)
  const value = Number(raw)
  if (value < min) throw new UsageError(`--${name}: не меньше ${min}`)
  return value
}

/** Without --full the value stays within `limit`; the refusal says what to do. */
function within(name: string, value: number, limit: number, unit: string, full: boolean): void {
  if (full || value <= limit) return
  throw new UsageError(
    `--${name} ${spaced(value)}: без --full не больше ${spaced(limit)} ${unit}. Полный режим тяжёлый (машина общая с другими проверками) — только на свободной машине.`,
  )
}

/** A wrong flag from parseArgs becomes a plain refusal. */
function flags<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
}

/** What a command prints when --full has lifted its limits. */
export function fullModeWarning(command: 'seed' | 'run'): string {
  const light = command === 'seed' ? `не больше ${spaced(LIGHT_LIMITS.tasks)} задач` : `не больше ${LIGHT_LIMITS.clients} клиентов и ${LIGHT_LIMITS.seconds} с`
  return (
    `ВНИМАНИЕ: полный режим (--full). Пределы сняты (в лёгком — ${light}). ` +
    'Большая база и сотня клиентов сильно грузят общую машину и сервер — запускайте, когда она свободна.'
  )
}

/** A server address as `http://host:port`: a path or a trailing slash is dropped. */
export function parseBase(raw: string | undefined): string {
  if (!raw) throw new UsageError('--base: нужен адрес сервера, например http://127.0.0.1:3312')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UsageError(`--base: «${raw}» — не адрес`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UsageError(`--base: нужен http:// или https://, а не «${raw}»`)
  return url.origin
}

export interface SeedArgs {
  tasks: number
  people: number
  months: number
  full: boolean
}

export const SEED_USAGE =
  'Использование: npm run load:seed -w apps/server -- [--tasks 10000] [--people 100] [--months 12] [--full]\nПеременная DATABASE_URL обязательна.'

export function parseSeedArgs(argv: readonly string[]): SeedArgs {
  const values = flags(
    () =>
      parseArgs({
        args: [...argv],
        options: { tasks: { type: 'string' }, people: { type: 'string' }, months: { type: 'string' }, full: { type: 'boolean' } },
      }).values,
  )
  const full = values.full === true
  const args: SeedArgs = {
    tasks: whole('tasks', values.tasks, DEFAULTS.tasks),
    people: whole('people', values.people, DEFAULTS.people, MIN_PEOPLE),
    months: whole('months', values.months, DEFAULTS.months),
    full,
  }
  within('tasks', args.tasks, LIGHT_LIMITS.tasks, 'задач', full)
  return args
}

export interface RunArgs {
  base: string
  clients: number
  seconds: number
  owner: string
  serverPid: number | null
  out: string | null
  full: boolean
}

export const RUN_USAGE =
  'Использование: npm run load:run -w apps/server -- --base http://127.0.0.1:3312 [--clients 10] [--seconds 60] [--owner owner] [--server-pid <PID>] [--out файл.json] [--full]'

export function parseRunArgs(argv: readonly string[]): RunArgs {
  const values = flags(
    () =>
      parseArgs({
        args: [...argv],
        options: {
          base: { type: 'string' },
          clients: { type: 'string' },
          seconds: { type: 'string' },
          owner: { type: 'string' },
          'server-pid': { type: 'string' },
          out: { type: 'string' },
          full: { type: 'boolean' },
        },
      }).values,
  )
  const full = values.full === true
  const args: RunArgs = {
    base: parseBase(values.base),
    clients: whole('clients', values.clients, DEFAULTS.clients),
    seconds: whole('seconds', values.seconds, DEFAULTS.seconds),
    owner: values.owner ?? DEFAULTS.owner,
    serverPid: values['server-pid'] === undefined ? null : whole('server-pid', values['server-pid'], 0),
    out: values.out ?? null,
    full,
  }
  within('clients', args.clients, LIGHT_LIMITS.clients, 'клиентов', full)
  within('seconds', args.seconds, LIGHT_LIMITS.seconds, 'с', full)
  return args
}

export interface MeasureArgs {
  base: string
  /** Logins to measure as; empty = the default pair (the owner and the first employee of the seed). */
  logins: string[]
  runs: number
  out: string | null
}

export const MEASURE_USAGE =
  'Использование: npm run load:measure -w apps/server -- --base http://127.0.0.1:3312 [--login owner --login emp001] [--runs 20] [--out файл.json]'

export function parseMeasureArgs(argv: readonly string[]): MeasureArgs {
  const values = flags(
    () =>
      parseArgs({
        args: [...argv],
        options: { base: { type: 'string' }, login: { type: 'string', multiple: true }, runs: { type: 'string' }, out: { type: 'string' } },
      }).values,
  )
  return {
    base: parseBase(values.base),
    logins: values.login ?? [],
    runs: whole('runs', values.runs, DEFAULTS.runs),
    out: values.out ?? null,
  }
}
