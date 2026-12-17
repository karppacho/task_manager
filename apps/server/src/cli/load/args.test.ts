import { describe, expect, it } from 'vitest'
import {
  DEFAULTS,
  fullModeWarning,
  LIGHT_LIMITS,
  loadDatabaseName,
  parseBase,
  parseMeasureArgs,
  parseRunArgs,
  parseSeedArgs,
  UsageError,
} from './args'

const refusal = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError)
    return (error as Error).message
  }
  throw new Error('expected a refusal')
}

describe('the database the seed may fill', () => {
  it('accepts the throwaway databases of the checks and of the load', () => {
    expect(loadDatabaseName('postgres://tasks:dev@127.0.0.1:5433/tasks_check_qload')).toBe('tasks_check_qload')
    expect(loadDatabaseName('postgres://tasks:dev@127.0.0.1:5433/tasks_check_qa')).toBe('tasks_check_qa')
    expect(loadDatabaseName('postgres://tasks:dev@127.0.0.1:5433/tasks_load')).toBe('tasks_load')
    expect(loadDatabaseName('postgres://tasks:dev@127.0.0.1:5433/tasks_load_20k')).toBe('tasks_load_20k')
  })

  it("refuses the stand's database, the other chats' databases and anything that only looks alike", () => {
    for (const name of ['tasks', 'tasks_check', 'tasks_check_d', 'tasks_test_ab12', 'postgres', 'my_tasks_load', 'xtasks_check_q', 'TASKS_LOAD', 'tasks_check_q-x']) {
      expect(refusal(() => loadDatabaseName(`postgres://tasks:dev@127.0.0.1:5432/${name}`)), name).toContain('не нагрузочная')
    }
    expect(refusal(() => loadDatabaseName('postgres://tasks:dev@127.0.0.1:5433/'))).toContain('не нагрузочная')
  })

  it('wants DATABASE_URL, and a URL', () => {
    expect(refusal(() => loadDatabaseName(undefined))).toContain('DATABASE_URL не задан')
    expect(refusal(() => loadDatabaseName('не адрес'))).toContain('не похож на адрес')
  })

  it('does not take a name from the query string or the credentials', () => {
    expect(refusal(() => loadDatabaseName('postgres://tasks_load:dev@127.0.0.1:5433/tasks?db=tasks_load'))).toContain('«tasks»')
    expect(refusal(() => loadDatabaseName('postgres://tasks:dev@tasks_load/tasks'))).toContain('«tasks»')
  })
})

describe('load:seed flags', () => {
  it('has the defaults of the plan', () => {
    expect(parseSeedArgs([])).toEqual({ tasks: 10_000, people: 100, months: 12, full: false })
  })

  it('takes the numbers', () => {
    expect(parseSeedArgs(['--tasks', '2000', '--people', '40', '--months', '6'])).toEqual({ tasks: 2000, people: 40, months: 6, full: false })
  })

  it('stops at 10 000 tasks without --full, and says so', () => {
    expect(parseSeedArgs(['--tasks', String(LIGHT_LIMITS.tasks)]).tasks).toBe(10_000)
    expect(refusal(() => parseSeedArgs(['--tasks', '10001']))).toContain('без --full не больше 10 000 задач')
    expect(refusal(() => parseSeedArgs(['--tasks', '20000']))).toContain('--full')
  })

  it('lifts the limit with --full', () => {
    expect(parseSeedArgs(['--tasks', '20000', '--full'])).toMatchObject({ tasks: 20_000, full: true })
  })

  it('refuses what is not a whole number, and too few people', () => {
    expect(refusal(() => parseSeedArgs(['--tasks', 'много']))).toContain('нужно целое число')
    refusal(() => parseSeedArgs(['--tasks', '-5']))
    expect(refusal(() => parseSeedArgs(['--tasks', '1.5']))).toContain('нужно целое число')
    expect(refusal(() => parseSeedArgs(['--tasks', '0']))).toContain('не меньше 1')
    expect(refusal(() => parseSeedArgs(['--people', '2']))).toContain('не меньше 3')
  })

  it('refuses a flag it does not know', () => {
    expect(refusal(() => parseSeedArgs(['--taskz', '5']))).toContain('taskz')
  })
})

describe('load:run flags', () => {
  const base = ['--base', 'http://127.0.0.1:3312']

  it('has the defaults of the plan: 10 clients for 60 seconds', () => {
    expect(parseRunArgs(base)).toEqual({
      base: 'http://127.0.0.1:3312',
      clients: DEFAULTS.clients,
      seconds: DEFAULTS.seconds,
      owner: 'owner',
      serverPid: null,
      out: null,
      full: false,
    })
  })

  it('stops at 10 clients and 60 seconds without --full', () => {
    expect(parseRunArgs([...base, '--clients', '10', '--seconds', '60']).clients).toBe(10)
    expect(refusal(() => parseRunArgs([...base, '--clients', '11']))).toContain('без --full не больше 10 клиентов')
    expect(refusal(() => parseRunArgs([...base, '--seconds', '61']))).toContain('без --full не больше 60 с')
    expect(refusal(() => parseRunArgs([...base, '--clients', '100']))).toContain('--full')
  })

  it('lifts both limits with --full', () => {
    expect(parseRunArgs([...base, '--clients', '100', '--seconds', '300', '--full'])).toMatchObject({ clients: 100, seconds: 300, full: true })
  })

  it('wants the address of the server, a real one', () => {
    expect(refusal(() => parseRunArgs([]))).toContain('--base')
    expect(refusal(() => parseRunArgs(['--base', '127.0.0.1:3312']))).toContain('--base')
    expect(refusal(() => parseRunArgs(['--base', 'ftp://example.com']))).toContain('http://')
  })

  it('takes the server PID, the owner login and the report file', () => {
    expect(parseRunArgs([...base, '--server-pid', '4242', '--owner', 'nikita', '--out', 'run.json'])).toMatchObject({
      serverPid: 4242,
      owner: 'nikita',
      out: 'run.json',
    })
    expect(refusal(() => parseRunArgs([...base, '--server-pid', 'abc']))).toContain('--server-pid')
  })
})

describe('load:measure flags', () => {
  it('takes any number of --login', () => {
    expect(parseMeasureArgs(['--base', 'http://127.0.0.1:3312', '--login', 'owner', '--login', 'emp007'])).toEqual({
      base: 'http://127.0.0.1:3312',
      logins: ['owner', 'emp007'],
      runs: 20,
      out: null,
    })
  })

  it('measures with no --login too (the seed has its own pair) and counts 20 requests by default', () => {
    expect(parseMeasureArgs(['--base', 'http://localhost:3312/']).logins).toEqual([])
    expect(parseMeasureArgs(['--base', 'http://localhost:3312', '--runs', '5']).runs).toBe(5)
  })
})

describe('the warning of the full mode', () => {
  it('says what was lifted and when to run it', () => {
    expect(fullModeWarning('seed')).toContain('--full')
    expect(fullModeWarning('seed')).toContain('не больше 10 000 задач')
    expect(fullModeWarning('run')).toContain('не больше 10 клиентов и 60 с')
    expect(fullModeWarning('run')).toContain('когда она свободна')
  })
})

describe('the server address', () => {
  it('keeps the origin: no path, no trailing slash', () => {
    expect(parseBase('http://127.0.0.1:3312/')).toBe('http://127.0.0.1:3312')
    expect(parseBase('http://127.0.0.1:3312/api/workspace')).toBe('http://127.0.0.1:3312')
    expect(parseBase('https://tasks.example.com')).toBe('https://tasks.example.com')
  })
})
