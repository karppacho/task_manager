// Reviewable K/L harness: default `plan` only reads Git and writes its manifest; no Postgres or app/load process.
// prepare/run additionally require the exact manifest digest supplied with --execute-reviewed.
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, mkdir, realpath, rename, unlink } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify, parseArgs } from 'node:util'
import pg from 'pg'
import { adminUrl, BASELINE_SHA, digest, evaluate, makePlan, planText, POLICY, PORT, saveOwnedChildMetadata, validatePlan, within, type Envelope, type Plan, type Version, type Volume } from './contract'
import { busyPercent, cpuTimes } from '../../cli/load/cpu'

const exec = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const harnessRoot = path.resolve(here, '../../../../..')
const outputRoot = path.join(harnessRoot, '.tmp/finish-load')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function bounded<T>(promise: Promise<T>, timeoutMs: number, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(reason)), timeoutMs) })]) }
  finally { clearTimeout(timer) }
}
const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'run-id': { type: 'string' }, 'baseline-root': { type: 'string' }, 'candidate-root': { type: 'string' }, 'candidate-sha': { type: 'string' }, manifest: { type: 'string' }, 'execute-reviewed': { type: 'string' }, trial: { type: 'string' } } })
const command = positionals[0] ?? 'plan'
if (positionals.length > 1 || !['plan', 'prepare', 'run'].includes(command)) throw new Error('Use plan, prepare or run')

async function git(root: string, args: string[]): Promise<string> {
  return (await exec('git', ['-C', root, ...args], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 })).stdout.trim()
}
async function version(root: string, expected?: string): Promise<Version> {
  const actual = await realpath(root)
  const top = await realpath(await git(actual, ['rev-parse', '--show-toplevel']))
  if (top !== actual || !path.basename(actual).startsWith('tm-finish-') || !(await git(actual, ['branch', '--show-current'])).startsWith('finish/')) throw new Error('Only an owned finish worktree is allowed')
  const sha = await git(actual, ['rev-parse', 'HEAD'])
  if (expected && sha !== expected) throw new Error('Selected worktree moved from the exact reviewed source SHA')
  await git(actual, ['diff', '--quiet', 'HEAD'])
  return { root: actual, sha }
}
async function frozen(plan: Plan): Promise<void> {
  await version(plan.harness.root, plan.harness.sha)
  await version(plan.baseline.root, plan.baseline.sha)
  await version(plan.candidate.root, plan.candidate.sha)
  const migrationTrees = await Promise.all([plan.baseline, plan.candidate].map((item) => git(item.root, ['ls-tree', '-r', 'HEAD', '--', 'apps/server/drizzle'])))
  if (migrationTrees[0] !== migrationTrees[1]) throw new Error('The same snapshot cannot compare different migration trees')
}
async function json(file: string): Promise<any> { return JSON.parse(await readFile(file, 'utf8')) }
async function save(file: string, value: unknown, exclusive = false): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`
  if (exclusive) await writeFile(file, text, { flag: 'wx', mode: 0o600 })
  else {
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600 })
    await rename(temporary, file)
  }
}
const childEnv = (database?: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE']) if (process.env[key]) env[key] = process.env[key]
  if (database) env.FINISH_LOAD_DB_URL = database
  // No inherited DATABASE_URL, NODE_OPTIONS, .env, TG, VAPID, S3 or WEB_DIST configuration.
  return env
}
type OwnedChild = { process: ChildProcess; finished: Promise<number>; logSaved: Promise<void>; ready: Promise<any>; nonce: string; stopped: boolean }
async function launch(root: string, mode: string, out: string, args: string[] = [], database?: string): Promise<OwnedChild> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(here, 'child.ts'), '--mode', mode, '--root', root, '--out', out, ...args], { cwd: path.join(root, 'apps/server'), env: childEnv(database), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const owned: OwnedChild = { process: child, nonce: '', stopped: false, finished: Promise.resolve(-1), logSaved: Promise.resolve(), ready: mode === 'server' ? new Promise((resolve) => child.once('message', resolve)) : Promise.resolve(null) }
  let log = ''
  const collect = (chunk: Buffer) => { if (log.length < 100_000) log += chunk.toString('utf8') }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  owned.finished = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? -1))
  })
  // Exit and log I/O are separate: a failed log write must never be mistaken for a still-running child.
  owned.logSaved = owned.finished.then(() => writeFile(`${out}.log`, log, { flag: 'wx', mode: 0o600 }))
  void owned.logSaved.catch(() => undefined) // Observed below even if metadata fails before the exit.
  await saveOwnedChildMetadata(
    () => save(`${out}.process.json`, { pid: child.pid, mode, root, startedAt: new Date().toISOString(), command: [process.execPath, '--import', 'tsx', path.join(here, 'child.ts'), '--mode', mode, '--root', root, '--out', out, ...args] }, true),
    () => stop(owned),
  )
  return owned
}
async function stop(owned: OwnedChild): Promise<void> {
  if (owned.stopped || owned.process.exitCode !== null || owned.process.signalCode !== null) { await owned.logSaved; return }
  owned.stopped = true
  // Only this invocation's ChildProcess handle is eligible. Never enumerate/kill a listener or an old manifest PID.
  if (owned.nonce && owned.process.connected) owned.process.send({ stop: owned.nonce })
  else owned.process.kill('SIGTERM')
  const exited = await bounded(owned.finished.then(() => true), 10_000, 'Owned child stop timeout').catch(() => false)
  if (!exited) {
    if (owned.process.exitCode === null && owned.process.signalCode === null) owned.process.kill('SIGTERM')
    await bounded(owned.finished, 5000, 'Owned child did not stop; do not restore its database')
  }
  await owned.logSaved
}
async function child(root: string, mode: string, out: string, args: string[], database: string | undefined, timeoutMs: number): Promise<any> {
  const owned = await launch(root, mode, out, args, database)
  try {
    const code = await bounded(owned.finished, timeoutMs, `Bounded ${mode} child timed out`)
    if (code !== 0) throw new Error(`${mode} child failed; inspect its local redacted log`)
    return await json(out)
  } finally { await stop(owned) }
}
async function freePort(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createServer()
    socket.once('error', () => reject(new Error('Own port3505 is busy; no existing listener will be stopped')))
    socket.listen(PORT, '127.0.0.1', () => socket.close((error) => error ? reject(error) : resolve()))
  })
}
async function startServer(target: Version, directory: string, database: string): Promise<OwnedChild> {
  await freePort()
  const nonce = randomUUID()
  const owned = await launch(target.root, 'server', path.join(directory, 'server-pid.json'), ['--nonce', nonce], database)
  owned.nonce = nonce
  try {
    await bounded(Promise.race([
      owned.ready.then((value: any) => {
        const ready = value?.ready
        if (!ready || ready.pid !== owned.process.pid || ready.nonce !== nonce || ready.root !== target.root || ready.port !== PORT || ready.database !== new URL(database).pathname.slice(1)) throw new Error('Owned server identity mismatch')
      }),
      owned.finished.then(() => { throw new Error('Owned server stopped before readiness') }),
    ]), 30_000, 'Owned server readiness timed out')
    await save(path.join(directory, 'process-manifest.json'), { pid: owned.process.pid, nonce, source: target, port: PORT, database: new URL(database).pathname.slice(1), startedAt: new Date().toISOString(), command: [process.execPath, '--import', 'tsx', path.join(here, 'child.ts'), '--mode', 'server', '--root', target.root], schedule: false, integrations: 'no TG/VAPID/S3/WEB_DIST; explicit test config' }, true)
    return owned
  } catch (error) { await stop(owned); throw error }
}

type Fingerprint = { tables: { table: string; rows: number; sha256: string }[]; sequences: unknown[]; sha256: string }
async function fingerprint(raw: string): Promise<Fingerprint> {
  const client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5000, statement_timeout: 120_000 })
  await client.connect()
  try {
    const names = await client.query<{ schema: string; name: string }>(`select n.nspname schema, c.relname name from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.relkind='r' and n.nspname in ('public','drizzle') order by n.nspname,c.relname`)
    const tables = []
    for (const name of names.rows) {
      const qualified = `${pg.escapeIdentifier(name.schema)}.${pg.escapeIdentifier(name.name)}`
      const rows = await client.query<{ hash: string }>(`select md5(to_jsonb(t)::text) hash from ${qualified} t order by hash`)
      const hash = createHash('sha256')
      for (const row of rows.rows) hash.update(row.hash).update('\n')
      tables.push({ table: `${name.schema}.${name.name}`, rows: rows.rowCount!, sha256: hash.digest('hex') })
    }
    const sequenceNames = await client.query<{ schema: string; name: string }>(`select schemaname schema, sequencename name from pg_sequences where schemaname in ('public','drizzle') order by schemaname,sequencename`)
    const sequences = []
    for (const name of sequenceNames.rows) sequences.push({ sequence: `${name.schema}.${name.name}`, ...(await client.query(`select last_value::text, is_called from ${pg.escapeIdentifier(name.schema)}.${pg.escapeIdentifier(name.name)}`)).rows[0] })
    return { tables, sequences, sha256: digest(JSON.stringify({ tables, sequences })) }
  } finally { await client.end() }
}
const same = (left: Fingerprint, right: Fingerprint) => {
  if (left.sha256 !== right.sha256 || JSON.stringify(left.tables) !== JSON.stringify(right.tables) || JSON.stringify(left.sequences) !== JSON.stringify(right.sequences)) throw new Error('Snapshot/restore table counts or fingerprints differ')
}

class Databases {
  readonly client: pg.Client
  constructor(readonly plan: Plan, readonly connection: URL) { this.client = new pg.Client({ connectionString: connection.toString(), connectionTimeoutMillis: 5000, statement_timeout: 120_000 }) }
  url(name: string): string { this.allowed(name); const url = new URL(this.connection); url.pathname = `/${name}`; return url.toString() }
  allowed(name: string): string {
    if (!this.plan.volumes.some((volume) => [volume.seed, volume.snapshot, volume.work].includes(name))) throw new Error('Database is outside this exact reviewed manifest')
    return pg.escapeIdentifier(name)
  }
  marker(name: string): string { return `task-manager-finish-load:${this.plan.resourceId}:${name}` }
  async own(name: string): Promise<boolean> {
    const result = await this.client.query('select datallowconn, shobj_description(oid,\'pg_database\') marker from pg_database where datname=$1', [name])
    if (!result.rows.length) return false
    if (result.rows[0].marker !== this.marker(name)) throw new Error('Existing database lacks this run ownership marker; refusing to alter it')
    return true
  }
  async idle(name: string): Promise<void> {
    const active = await this.client.query('select count(*)::int n from pg_stat_activity where datname=$1', [name])
    if (active.rows[0].n !== 0) throw new Error('Owned database still has connections; no session will be terminated automatically')
  }
  async create(name: string, template?: string): Promise<void> {
    this.allowed(name)
    if (await this.own(name)) throw new Error('Resource already exists; prepare never overwrites an original snapshot')
    if (template) { if (!await this.own(template)) throw new Error('Owned template is missing'); await this.idle(template) }
    await this.client.query(`CREATE DATABASE ${this.allowed(name)}${template ? ` TEMPLATE ${this.allowed(template)}` : ''}`)
    await this.client.query(`COMMENT ON DATABASE ${this.allowed(name)} IS ${pg.escapeLiteral(this.marker(name))}`)
  }
  async seal(name: string): Promise<void> {
    if (!await this.own(name)) throw new Error('Owned database is missing')
    await this.idle(name)
    await this.client.query(`ALTER DATABASE ${this.allowed(name)} ALLOW_CONNECTIONS false`)
  }
  async restore(volume: Volume, expected: Fingerprint): Promise<Fingerprint> {
    if (await this.own(volume.work)) {
      await this.idle(volume.work)
      await this.client.query(`DROP DATABASE ${this.allowed(volume.work)}`)
    }
    await this.create(volume.work, volume.snapshot)
    // A template with ALLOW_CONNECTIONS=false produces a normal connectable clone; make that explicit.
    await this.client.query(`ALTER DATABASE ${this.allowed(volume.work)} ALLOW_CONNECTIONS true`)
    const actual = await fingerprint(this.url(volume.work))
    same(expected, actual)
    const client = new pg.Client({ connectionString: this.url(volume.work), connectionTimeoutMillis: 5000, statement_timeout: 120_000 })
    await client.connect()
    try { await client.query('ANALYZE') } finally { await client.end() }
    return actual
  }
}

async function quiet(): Promise<number[]> {
  const samples: number[] = []
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = cpuTimes()
    await sleep(2000)
    const value = busyPercent(before, cpuTimes())
    if (value === null) throw new Error('CPU quiet sample is unavailable')
    samples.push(value)
    if (value <= POLICY.cpuLimit) return samples
    if (attempt < 2) await sleep(5000)
  }
  throw new Error('Machine remains above40% CPU; no load was started. Retry after a quiet period')
}

async function prepare(plan: Plan, dbs: Databases): Promise<void> {
  for (const volume of plan.volumes) {
    await frozen(plan)
    const directory = within(plan.out, path.join(plan.out, `${volume.tasks / 1000}k`))
    await mkdir(directory, { recursive: true })
    await dbs.create(volume.seed)
    await child(plan.candidate.root, 'seed', path.join(directory, 'seed.json'), ['--tasks', String(volume.tasks), '--now', plan.seedNow], dbs.url(volume.seed), 300_000)
    const original = await fingerprint(dbs.url(volume.seed))
    await save(path.join(directory, 'original-fingerprint.json'), original, true)
    // The immutable original is captured BEFORE any warmup, HTTP request or mutating load.
    await dbs.create(volume.snapshot, volume.seed)
    same(original, await fingerprint(dbs.url(volume.snapshot)))
    await dbs.seal(volume.snapshot)
    await dbs.seal(volume.seed)
    await dbs.restore(volume, original)
    for (const target of ['baseline', 'candidate'] as const) await child(plan[target].root, 'search', path.join(directory, `search-${target}.json`), [], dbs.url(volume.work), 180_000)
    await save(path.join(directory, 'prepared.json'), { snapshot: volume.snapshot, fingerprint: original.sha256, verifiedRestore: true, sealed: true, staff: POLICY.staff, totalPeople: POLICY.totalPeople }, true)
    console.log(JSON.stringify({ prepared: volume.tasks, snapshot: volume.snapshot, fingerprint: original.sha256 }))
  }
}

async function run(plan: Plan, dbs: Databases): Promise<void> {
  const stateFile = path.join(plan.out, 'trials.json')
  let state: Record<string, any[]> = {}
  try { state = await json(stateFile) } catch (error: any) { if (error.code !== 'ENOENT') throw error }
  const trials = values.trial ? plan.trials.filter((trial) => trial.id === values.trial) : plan.trials
  if (!trials.length) throw new Error('Unknown fixed trial id')
  for (const trial of trials) {
    const attempts = state[trial.id] ?? []
    if (attempts.at(-1)?.verdict?.pass) continue
    if (attempts.length && !values.trial) throw new Error('A failed profile requires an explicit --trial retry after review; no automatic load loop')
    if (attempts.length >= 2) throw new Error('At most2 explicitly requested attempts per fixed profile; review results before creating a new plan')
    await frozen(plan)
    const volume = plan.volumes.find((item) => item.tasks === trial.volume)!
    const volumeDirectory = path.join(plan.out, `${volume.tasks / 1000}k`)
    const original: Fingerprint = await json(path.join(volumeDirectory, 'original-fingerprint.json'))
    const prepared = await json(path.join(volumeDirectory, 'prepared.json'))
    if (!prepared.verifiedRestore || prepared.fingerprint !== original.sha256) throw new Error('Immutable prepared snapshot proof missing')
    await freePort()
    const restored = await dbs.restore(volume, original)
    const directory = within(plan.out, path.join(plan.out, trial.id, `attempt-${attempts.length + 1}`))
    await mkdir(directory, { recursive: true })
    const attempt: any = { number: attempts.length + 1, startedAt: new Date().toISOString(), trial, source: plan[trial.version], restoredFingerprint: restored.sha256, directory }
    state[trial.id] = [...attempts, attempt]
    await save(stateFile, state)
    let server: OwnedChild | null = null
    try {
      const database = dbs.url(volume.work)
      server = await startServer(plan[trial.version], directory, database)
      attempt.pid = server.process.pid
      attempt.warm = await child(plan[trial.version].root, 'warm', path.join(directory, 'warm.json'), [], undefined, 60_000)
      attempt.quietSamples = await quiet()
      const envelope: Envelope = await child(plan[trial.version].root, 'profile', path.join(directory, 'profile.json'), ['--kind', trial.kind, '--pid', String(server.process.pid)], undefined, 360_000)
      await frozen(plan)
      attempt.verdict = evaluate(trial, envelope)
      attempt.metrics = envelope
      if (!attempt.verdict.pass) throw new Error(`Trial gate failed: ${attempt.verdict.failures.join('; ')}`)
    } catch (error) {
      attempt.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      try {
        if (server) await stop(server)
        attempt.serverStopped = true
      } finally {
        attempt.finishedAt = new Date().toISOString()
        await save(stateFile, state)
        await save(path.join(plan.out, 'summary.json'), { planDigest: digest(planText(plan)), baseline: plan.baseline.sha, candidate: plan.candidate.sha, complete: plan.trials.every((item) => state[item.id]?.at(-1)?.verdict?.pass === true && state[item.id]?.at(-1)?.serverStopped === true), nominalProfiles: 12, trials: state })
      }
    }
    console.log(JSON.stringify({ trial: trial.id, pass: true, pid: attempt.pid, serverStopped: true }))
  }
}

try {
  if (command === 'plan') {
    if (!values['run-id'] || !values['candidate-root'] || !values['candidate-sha']) throw new Error('plan requires --run-id, --candidate-root and exact --candidate-sha')
    const harness = await version(harnessRoot)
    const baseline = await version(values['baseline-root'] ?? path.join(harnessRoot, '../tm-finish-baseline'), BASELINE_SHA)
    const candidate = await version(values['candidate-root'], values['candidate-sha'])
    const out = within(outputRoot, path.join(outputRoot, values['run-id']))
    const plan = makePlan({ runId: values['run-id'], resourceId: randomUUID(), now: new Date(), harness, baseline, candidate, out })
    await frozen(plan)
    await mkdir(out, { recursive: true })
    within(harnessRoot, await realpath(out))
    const manifest = path.join(out, 'manifest.json')
    const raw = planText(plan)
    await writeFile(manifest, raw, { flag: 'wx', mode: 0o600 })
    console.log(JSON.stringify({ planOnly: true, manifest, sha256: digest(raw), profiles: plan.trials.length, volumes: plan.volumes, policy: plan.policy }, null, 2))
  } else {
    if (!values.manifest) throw new Error('A reviewed --manifest is required')
    const manifest = within(outputRoot, values.manifest)
    const raw = await readFile(manifest, 'utf8')
    const plan: Plan = JSON.parse(raw)
    validatePlan(plan, raw, values['execute-reviewed'])
    if (path.dirname(manifest) !== plan.out || within(outputRoot, plan.out) !== plan.out || path.resolve(plan.harness.root) !== harnessRoot) throw new Error('Manifest/output must belong to this harness worktree')
    within(harnessRoot, await realpath(plan.out))
    await frozen(plan)
    const connection = adminUrl(process.env.FINISH_LOAD_ADMIN_URL)
    const lock = within(plan.out, path.join(plan.out, 'execution.lock'))
    const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID(), command, startedAt: new Date().toISOString() })
    // A stale lock requires inspection of its exact PID; it never authorizes an automatic process kill.
    await writeFile(lock, owner, { flag: 'wx', mode: 0o600 })
    try {
      const dbs = new Databases(plan, connection)
      await dbs.client.connect()
      try { if (command === 'prepare') await prepare(plan, dbs); else await run(plan, dbs) } finally { await dbs.client.end() }
    } finally {
      if (await readFile(lock, 'utf8') === owner) await unlink(lock)
    }
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message.replace(/postgres(?:ql)?:\/\/\S+/gi, '[database URL]').replace(/tm_session=[^\s]+/g, '[cookie]'))
  process.exitCode = 1
}
