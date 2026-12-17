// Test orchestration only. No database, process or network side effects on import.
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { MeasureReport } from '../../cli/load/measurer'
import type { RunReport } from '../../cli/load/runner'

export const BASELINE_SHA = process.env.FINISH_BASELINE_SHA ?? 'b'.repeat(40)
export const PORT = 3505
export const BASE = `http://127.0.0.1:${PORT}`
export const POLICY = { staff: 99, totalPeople: 100, months: 12, warmSeconds: 25, warmMaxSeconds: 30, cpuLimit: 40, schedule: false } as const
export type Version = { root: string; sha: string }
export type Volume = { tasks: number; seed: string; snapshot: string; work: string }
export type Trial = { id: string; volume: number; version: 'baseline' | 'candidate'; kind: 'smoke' | 'full' | 'measure'; argv: string[] }
export interface Plan {
  format: 1
  runId: string
  resourceId: string
  createdAt: string
  seedNow: string
  harness: Version
  baseline: Version
  candidate: Version
  out: string
  policy: typeof POLICY
  volumes: Volume[]
  trials: Trial[]
}

export function within(root: string, target: string): string {
  const resolved = path.resolve(target)
  const relative = path.relative(path.resolve(root), resolved)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('Path must be strictly inside the owned output directory')
  return resolved
}

export function databaseNames(runId: string, tasks: number): Volume {
  if (!/^[a-z0-9][a-z0-9_]{0,17}$/.test(runId) || ![10_000, 20_000].includes(tasks)) throw new Error('Invalid fixed load resource name')
  const seed = `tasks_load_finish_${runId}_${tasks / 1000}k`
  return { tasks, seed, snapshot: `${seed}_snapshot`, work: `${seed}_work` }
}

export function adminUrl(raw: string | undefined): URL {
  if (!raw) throw new Error('Set FINISH_LOAD_ADMIN_URL explicitly; no .env file is read')
  const url = new URL(raw)
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port !== '5433' || url.pathname !== '/postgres' || url.search || url.hash) {
    throw new Error('Only an explicit loopback Postgres5433 /postgres admin connection is allowed')
  }
  return url
}

export function makePlan(input: { runId: string; resourceId: string; now: Date; harness: Version; baseline: Version; candidate: Version; out: string }): Plan {
  if (input.baseline.sha !== BASELINE_SHA || ![input.baseline.sha, input.harness.sha, input.candidate.sha].every((sha) => /^[a-f0-9]{40}$/.test(sha))) throw new Error('Exact reviewed source SHAs are required')
  if (path.resolve(input.baseline.root) === path.resolve(input.candidate.root)) throw new Error('Baseline and candidate must be separate worktrees')
  const volumes = [10_000, 20_000].map((tasks) => databaseNames(input.runId, tasks))
  const trials: Trial[] = []
  for (const volume of volumes) for (const version of ['baseline', 'candidate'] as const) for (const kind of ['smoke', 'full', 'measure'] as const) {
    trials.push({
      id: `${volume.tasks / 1000}k-${version}-${kind}`, volume: volume.tasks, version, kind,
      argv: kind === 'measure' ? ['--base', BASE, '--runs', '20'] : ['--base', BASE, '--clients', kind === 'full' ? '100' : '10', '--seconds', '60', ...(kind === 'full' ? ['--full'] : [])],
    })
  }
  return { format: 1, runId: input.runId, resourceId: input.resourceId, harness: input.harness, baseline: input.baseline, candidate: input.candidate, out: input.out, createdAt: input.now.toISOString(), seedNow: input.now.toISOString(), policy: POLICY, volumes, trials }
}

export const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
export const planText = (plan: Plan): string => `${JSON.stringify(plan, null, 2)}\n`

/** Once spawn succeeds, a metadata write failure must clean up that same owned handle before it can escape. */
export async function saveOwnedChildMetadata(write: () => Promise<void>, stop: () => Promise<void>): Promise<void> {
  try { await write() } catch (original) {
    try { await stop() } catch (cleanup) {
      const reason = (error: unknown) => error instanceof Error ? error.message : String(error)
      throw new AggregateError([original, cleanup], `Owned child metadata failed: ${reason(original)}; cleanup failed: ${reason(cleanup)}`, { cause: original })
    }
    throw original
  }
}

/** A file edited after review cannot quietly widen the resource set or the 12 fixed profiles. */
export function validatePlan(value: Plan, raw: string, approvedDigest: string | undefined): void {
  if (!approvedDigest || approvedDigest !== digest(raw)) throw new Error('Execution requires --execute-reviewed with the exact reviewed manifest SHA256')
  const expected = makePlan({ runId: value.runId, resourceId: value.resourceId, now: new Date(value.createdAt), harness: value.harness, baseline: value.baseline, candidate: value.candidate, out: value.out })
  if (value.format !== 1 || value.seedNow !== expected.seedNow || JSON.stringify(value.policy) !== JSON.stringify(expected.policy) || JSON.stringify(value.volumes) !== JSON.stringify(expected.volumes) || JSON.stringify(value.trials) !== JSON.stringify(expected.trials)) throw new Error('Manifest differs from the fixed load contract')
}

export interface Probe {
  httpJsonErrors: number
  wsJsonErrors: number
  http5xx: number
  ordinaryEvents: number
  ordinaryWorkspaceTriggers: number
  workspaceTriggers: number
  allowedWorkspaceTriggers: number
}
export const emptyProbe = (): Probe => ({ httpJsonErrors: 0, wsJsonErrors: 0, http5xx: 0, ordinaryEvents: 0, ordinaryWorkspaceTriggers: 0, workspaceTriggers: 0, allowedWorkspaceTriggers: 0 })
export interface Envelope { report: RunReport | MeasureReport; probe: Probe; serverCpu: { seconds: number | null; wallSeconds: number; percentOfOneCore: number | null } }
export interface Verdict { pass: boolean; failures: string[]; noisy: boolean }

/** A zero process exit code is only transport success; all these report checks still have to pass. */
export function evaluate(trial: Trial, value: Envelope): Verdict {
  const failures: string[] = []
  const require = (condition: boolean, reason: string) => { if (!condition) failures.push(reason) }
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  try {
    for (const key of ['httpJsonErrors', 'wsJsonErrors', 'http5xx', 'ordinaryWorkspaceTriggers'] as const) require(value.probe[key] === 0, `${key} must be 0`)
    const machine = value.report.machine
    require(value.report.base === BASE, 'Only the owned loopback origin is allowed')
    const noisy = !finite(machine.busyBeforePercent) || machine.busyBeforePercent > POLICY.cpuLimit
    require(!noisy, 'CPU before measurement must be known and <=40%; restore and retry this profile after a quiet period')
    require(finite(value.serverCpu.seconds) && finite(value.serverCpu.percentOfOneCore), 'Exact server PID CPU measurement is required')
    if (trial.kind === 'measure') {
      const report = value.report as MeasureReport
      require(report.runs === 20 && report.people.length === 2, 'Measure must contain both roles and 20 repetitions')
      require(new Set(report.people.map((person) => person.login)).size === 2, 'Both distinct measured identities are required')
      for (const person of report.people) {
        require(['owner', 'emp001'].includes(person.login) && person.role !== null, 'Expected seeded identity and role')
        require(person.endpoints.length === 3 && new Set(person.endpoints.map((endpoint) => endpoint.path)).size === 3 && person.endpoints.every((endpoint) => ['/api/workspace', '/api/chats/unread', '/api/notifications/unread'].includes(endpoint.path)), 'All 3 distinct measured endpoints are required')
        for (const endpoint of person.endpoints) {
          require(endpoint.status === 200 && endpoint.errors === 0 && endpoint.facts !== null, `Measure ${person.login} ${endpoint.path}: valid JSON and no errors required`)
          require(endpoint.ms.count === 20 && [endpoint.ms.p50, endpoint.ms.p95, endpoint.ms.max, endpoint.bytes, endpoint.gzipBytes].every(finite), `Measure ${person.login} ${endpoint.path}: complete timing and bytes required`)
        }
      }
    } else {
      const report = value.report as RunReport
      const clients = trial.kind === 'full' ? 100 : 10
      require(report.options.clients === clients && report.options.seconds === 60 && report.clients.length === clients && new Set(report.clients.map((seat) => seat.login)).size === clients, 'Exact unique clients and 60-second action window required')
      require(report.actions.sent === 60 && report.actions.ok === report.actions.sent && report.actions.unanswered === 0 && Object.values(report.actions.failures).every((n) => n === 0), 'Every scheduled action must be sent, answered and successful')
      require(report.unfinished === 0 && report.socketsLost === 0 && report.actionToEvent.actionsWithoutEvent === 0, 'No pending requests, lost sockets or actions without events')
      require(report.actionToEvent.pairs > 0 && [report.actionToEvent.ms.p50, report.actionToEvent.ms.p95, report.actionToEvent.ms.max].every(finite), 'Action-to-event timings must have samples')
      require(!('skipped' in report.server), 'Runner must measure the exact server PID')
      require(report.start.length === 3 && report.addresses.length > 0, 'Startup and action address measurements must be present')
      for (const address of [...report.start, ...report.addresses]) require(address.errors === 0 && address.unfinished === 0 && address.requests > 0 && [address.ms.p50, address.ms.p95, address.ms.max].every(finite), `No errors/pending or missing timings for ${address.label}`)
      require(value.probe.ordinaryEvents > 0, 'Ordinary task events must actually be observed')
      require(value.probe.workspaceTriggers === value.probe.allowedWorkspaceTriggers && report.reloads.list.triggerEvents === value.probe.allowedWorkspaceTriggers, 'Only resync/directory events may trigger workspace reloads')
      require(value.probe.allowedWorkspaceTriggers > 0 || report.reloads.list.reloads === 0, 'Ordinary task changes/removals must not reload workspace')
    }
    return { pass: failures.length === 0, failures, noisy }
  } catch {
    return { pass: false, failures: [...failures, 'Malformed or incomplete report JSON'], noisy: false }
  }
}
