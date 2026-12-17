// Copied reviewed lifecycle guards from finish-load/main.ts; no plan/prepare/seed entry point.
// Source, ownership, restore and CPU guards are unchanged; observer has a separate child and no prepare entry point.
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile, realpath, rename } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import pg from 'pg'
import { digest, POLICY, PORT, saveOwnedChildMetadata, type Plan, type Version, type Volume } from '../finish-load/contract'
import { busyPercent, cpuTimes } from '../../cli/load/cpu'

const exec = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
export const harnessRoot = path.resolve(here, '../../../../..')
export const outputRoot = path.join(harnessRoot, '.tmp/finish-observer')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function bounded<T>(promise: Promise<T>, timeoutMs: number, reason: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(reason)), timeoutMs) })]) }
  finally { clearTimeout(timer) }
}
export async function git(root: string, args: string[]): Promise<string> {
  return (await exec('git', ['-C', root, ...args], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 })).stdout.trim()
}
export async function version(root: string, expected?: string): Promise<Version> {
  const actual = await realpath(root)
  const top = await realpath(await git(actual, ['rev-parse', '--show-toplevel']))
  if (top !== actual || !path.basename(actual).startsWith('tm-finish-') || !(await git(actual, ['branch', '--show-current'])).startsWith('finish/')) throw new Error('Only an owned finish worktree is allowed')
  const sha = await git(actual, ['rev-parse', 'HEAD'])
  if (expected && sha !== expected) throw new Error('Selected worktree moved from the exact reviewed source SHA')
  await git(actual, ['diff', '--quiet', 'HEAD'])
  return { root: actual, sha }
}
export async function frozen(plan: Pick<Plan, 'harness' | 'baseline' | 'candidate'>): Promise<void> {
  await version(plan.harness.root, plan.harness.sha)
  await version(plan.baseline.root, plan.baseline.sha)
  await version(plan.candidate.root, plan.candidate.sha)
  const migrationTrees = await Promise.all([plan.baseline, plan.candidate].map((item) => git(item.root, ['ls-tree', '-r', 'HEAD', '--', 'apps/server/drizzle'])))
  if (migrationTrees[0] !== migrationTrees[1]) throw new Error('The same snapshot cannot compare different migration trees')
}
export async function json(file: string): Promise<any> { return JSON.parse(await readFile(file, 'utf8')) }
export async function save(file: string, value: unknown, exclusive = false): Promise<void> {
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
export type OwnedChild = { process: ChildProcess; finished: Promise<number>; logSaved: Promise<void>; ready: Promise<any>; nonce: string; stopped: boolean }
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
export async function stop(owned: OwnedChild): Promise<void> {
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
export async function child(root: string, mode: string, out: string, args: string[], database: string | undefined, timeoutMs: number): Promise<any> {
  const owned = await launch(root, mode, out, args, database)
  try {
    const code = await bounded(owned.finished, timeoutMs, `Bounded ${mode} child timed out`)
    if (code !== 0) throw new Error(`${mode} child failed; inspect its local redacted log`)
    return await json(out)
  } finally { await stop(owned) }
}
export async function freePort(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.createServer()
    socket.once('error', () => reject(new Error('Own port3505 is busy; no existing listener will be stopped')))
    socket.listen(PORT, '127.0.0.1', () => socket.close((error) => error ? reject(error) : resolve()))
  })
}
export async function startServer(target: Version, directory: string, database: string, traceNonce: string): Promise<OwnedChild> {
  await freePort()
  const nonce = randomUUID()
  const owned = await launch(target.root, 'server', path.join(directory, 'server-pid.json'), ['--nonce', nonce, '--trace-nonce', traceNonce], database)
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

export type Fingerprint = { tables: { table: string; rows: number; sha256: string }[]; sequences: unknown[]; sha256: string }
export async function fingerprint(raw: string): Promise<Fingerprint> {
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

export class Databases {
  readonly client: pg.Client
  constructor(readonly plan: Pick<Plan, 'volumes' | 'resourceId'>, readonly connection: URL) { this.client = new pg.Client({ connectionString: connection.toString(), connectionTimeoutMillis: 5000, statement_timeout: 120_000 }) }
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

export async function quiet(): Promise<number[]> {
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
