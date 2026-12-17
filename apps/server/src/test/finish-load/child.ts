// One owned node process. Imports the selected worktree's actual code; never reads an .env file.
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { BASE, emptyProbe, POLICY, PORT, type Envelope, type Probe } from './contract'
import { runWarm, saveWarmDiagnostic } from './warm'

const { values } = parseArgs({ options: { mode: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' }, kind: { type: 'string' }, pid: { type: 'string' }, nonce: { type: 'string' }, tasks: { type: 'string' }, now: { type: 'string' } } })
if (!values.root || !values.mode || !values.out) throw new Error('Owned child mode/root/out are required')
const root = path.resolve(values.root)
const out = path.resolve(values.out)
const source = <T>(relative: string): Promise<T> => import(pathToFileURL(path.join(root, 'apps/server/src', relative)).href) as Promise<T>
const output = (value: unknown) => writeFile(out, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const databaseUrl = (): string => {
  const raw = process.env.FINISH_LOAD_DB_URL
  const url = new URL(raw ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port !== '5433' || !/^\/tasks_load_finish_[a-z0-9_]+(?:_work)?$/.test(url.pathname) || url.search || url.hash) throw new Error('Owned child database guard failed')
  return url.toString()
}

async function seed(): Promise<void> {
  const { createDb, runMigrations } = await source<typeof import('../../db/client')>('db/client.ts')
  const { seedReferenceData } = await source<typeof import('../../db/reference-data')>('db/reference-data.ts')
  const { seedLoadData } = await source<typeof import('../../cli/load/seed-data')>('cli/load/seed-data.ts')
  const { parseSeedArgs } = await source<typeof import('../../cli/load/args')>('cli/load/args.ts')
  const args = parseSeedArgs(['--tasks', values.tasks!, '--people', String(POLICY.staff), '--months', String(POLICY.months), ...(Number(values.tasks) === 20_000 ? ['--full'] : [])])
  const handle = createDb(databaseUrl(), { max: 2 })
  try {
    await runMigrations(handle.db)
    await seedReferenceData(handle.db)
    const report = await seedLoadData(handle.db, { ...args, now: new Date(values.now!) })
    if (report.users !== POLICY.totalPeople || report.tasks !== args.tasks) throw new Error('Seed does not meet the fixed people/task counts')
    await output({ argv: ['--tasks', values.tasks, '--people', '99', '--months', '12', ...(args.full ? ['--full'] : [])], report })
  } finally { await handle.close() }
}

async function search(): Promise<void> {
  const { createDb } = await source<typeof import('../../db/client')>('db/client.ts')
  const { taskIdsWithWords } = await source<typeof import('../../modules/tasks/service')>('modules/tasks/service.ts')
  const handle = createDb(databaseUrl(), { max: 2 })
  try {
    await handle.pool.query('ANALYZE')
    const settings = await handle.pool.query('SHOW enable_seqscan')
    if (settings.rows[0].enable_seqscan !== 'on') throw new Error('Natural planner required: enable_seqscan must remain on')
    const frequency = await handle.pool.query<{ word: string; hits: string }>(`select word, count(distinct task_id)::text hits from messages cross join lateral regexp_split_to_table(replace(lower(body), 'ё', 'е'), '[^[:alnum:]]+') word where task_id is not null and deleted_at is null and length(word) >= 3 group by word order by count(distinct task_id) desc, word`)
    if (frequency.rows.length < 2) throw new Error('Representative search vocabulary is missing')
    const common = frequency.rows[0]!
    const rare = frequency.rows.at(-1)!
    const cases = [{ kind: 'common', words: [common.word], exactTokenTasks: Number(common.hits) }, { kind: 'rare', words: [rare.word], exactTokenTasks: Number(rare.hits) }, { kind: 'nohits', words: ['несуществующийфинишзапрос'], exactTokenTasks: 0 }]
    const plans = []
    for (const item of cases) {
      // This is the application's real builder and its real bound parameters, not a hand-written approximation.
      const query = taskIdsWithWords(handle.db, item.words).toSQL()
      const result = await handle.pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, query.params)
      const plan = result.rows[0]['QUERY PLAN'][0]
      plans.push({ ...item, query, plan })
    }
    // Token frequency selects the cases; the application's substring search may match more than an exact token.
    if (!(plans[0]!.plan.Plan['Actual Rows'] > plans[1]!.plan.Plan['Actual Rows'] && plans[1]!.plan.Plan['Actual Rows'] > 0 && plans[2]!.plan.Plan['Actual Rows'] === 0)) throw new Error('Search plans do not represent common, rare and no-hit cases')
    await output({ source: root, enableSeqscan: 'on', plans })
  } finally { await handle.close() }
}

async function server(): Promise<void> {
  const url = new URL(databaseUrl())
  if (!url.pathname.endsWith('_work') || !values.nonce) throw new Error('Server only admits an owned restored work database and nonce')
  const { createDb } = await source<typeof import('../../db/client')>('db/client.ts')
  const { loadConfig } = await source<typeof import('../../config')>('config.ts')
  const { buildApp } = await source<typeof import('../../app')>('app.ts')
  const handle = createDb(url.toString())
  const config = loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(PORT), PUBLIC_URL: BASE, DATABASE_URL: url.toString(), FILE_STORAGE: 'local', FILE_STORAGE_DIR: path.join(path.dirname(out), 'files'), HELP_TOURS: 'false' })
  const app = buildApp(config, { db: handle.db, schedule: POLICY.schedule })
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    try { await app.close() } finally { await handle.close() }
    if (process.connected) process.disconnect?.()
  }
  process.on('message', (message: unknown) => { if (message && typeof message === 'object' && 'stop' in message && message.stop === values.nonce) void close() })
  process.on('disconnect', () => { void close() })
  process.once('SIGTERM', () => { void close() })
  try {
    await app.listen({ host: '127.0.0.1', port: PORT })
    const identity = { pid: process.pid, nonce: values.nonce, root, port: PORT, database: url.pathname.slice(1), startedAt: new Date().toISOString(), schedule: POLICY.schedule }
    await output(identity)
    process.send?.({ ready: identity })
  } catch (error) { await close(); throw error }
}

async function probes(): Promise<Probe> {
  const probe = emptyProbe()
  const { Api } = await source<typeof import('../../cli/load/http')>('cli/load/http.ts')
  const original = Api.prototype.request
  Api.prototype.request = async function (...args: Parameters<typeof original>) {
    const reply = await original.apply(this, args)
    if (reply.status >= 500) probe.http5xx += 1
    if (reply.status > 0 && ![204, 205, 304].includes(reply.status)) {
      try { JSON.parse(reply.body.toString('utf8')) } catch { probe.httpJsonErrors += 1 }
    }
    return reply
  }
  const Native = globalThis.WebSocket
  const { reactionsTo } = await source<typeof import('../../cli/load/reactions')>('cli/load/reactions.ts')
  globalThis.WebSocket = class extends Native {
    constructor(...args: ConstructorParameters<typeof Native>) {
      super(...args)
      this.addEventListener('message', (message) => {
        try {
          const event = JSON.parse(String(message.data)) as Parameters<typeof reactionsTo>[0]
          if (!event || typeof event.type !== 'string') throw new Error('Missing event type')
          const reaction = reactionsTo(event)
          const ordinary = (event.type === 'task.changed' && !!event.task) || event.type === 'task.removed'
          if (ordinary) probe.ordinaryEvents += 1
          if (reaction.workspace) {
            probe.workspaceTriggers += 1
            if (ordinary) probe.ordinaryWorkspaceTriggers += 1
            if (event.type === 'tasks.resync' || event.type === 'directory.changed') probe.allowedWorkspaceTriggers += 1
          }
        } catch { probe.wsJsonErrors += 1 }
      })
    }
  }
  return probe
}

async function warm(): Promise<void> {
  const { Api, cookieOf } = await source<typeof import('../../cli/load/http')>('cli/load/http.ts')
  const result = await runWarm({ api: new Api(BASE), cookieOf, now: () => performance.now(), sleep, writeDiagnostic: (value) => saveWarmDiagnostic(`${out}.diagnostic.json`, value) })
  await output(result)
}

async function profile(): Promise<void> {
  const probe = await probes()
  const { parseRunArgs, parseMeasureArgs } = await source<typeof import('../../cli/load/args')>('cli/load/args.ts')
  const { processCpuSeconds } = await source<typeof import('../../cli/load/cpu')>('cli/load/cpu.ts')
  const pid = Number(values.pid)
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Exact owned server PID required')
  const before = await processCpuSeconds(pid)
  const started = performance.now()
  let report: Envelope['report']
  if (values.kind === 'measure') {
    const { measure } = await source<typeof import('../../cli/load/measurer')>('cli/load/measurer.ts')
    const args = parseMeasureArgs(['--base', BASE, '--runs', '20'])
    report = await measure({ ...args, logins: ['owner', 'emp001'] })
  } else {
    const { runLoad } = await source<typeof import('../../cli/load/runner')>('cli/load/runner.ts')
    const args = parseRunArgs(['--base', BASE, '--clients', values.kind === 'full' ? '100' : '10', '--seconds', '60', '--server-pid', String(pid), ...(values.kind === 'full' ? ['--full'] : [])])
    report = await runLoad(args)
  }
  const after = await processCpuSeconds(pid)
  const wallSeconds = (performance.now() - started) / 1000
  const seconds = before === null || after === null ? null : after - before
  await output({ report, probe, serverCpu: { seconds, wallSeconds, percentOfOneCore: seconds === null ? null : seconds / wallSeconds * 100 } } satisfies Envelope)
}

try {
  if (values.mode === 'seed') await seed()
  else if (values.mode === 'search') await search()
  else if (values.mode === 'server') await server()
  else if (values.mode === 'warm') await warm()
  else if (values.mode === 'profile') await profile()
  else throw new Error('Unknown owned child mode')
} catch (error) {
  // The raw exception can carry credentials or a session hint from the existing CLI. Keep only an opaque diagnostic here.
  const message = error instanceof Error ? error.message : String(error)
  console.error(JSON.stringify({ failed: values.mode, reason: message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[database URL]').replace(/tm_session=[^\s]+/g, '[cookie]'), fingerprint: createHash('sha256').update(message).digest('hex') }))
  process.exitCode = 1
}
