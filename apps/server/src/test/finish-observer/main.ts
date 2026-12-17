// Execution only: no plan/prepare/reseed mode. A new manifest is reviewed separately before this command is authorized.
import { randomUUID } from 'node:crypto'
import { readFile, mkdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { adminUrl, digest, evaluate, within, type Envelope, type Plan } from '../finish-load/contract'
import { coverage, validateObserverPlan, type ObserverPlan } from './contract'
import { child, Databases, freePort, frozen, git, harnessRoot, json, outputRoot, quiet, save, startServer, stop, type Fingerprint, type OwnedChild } from './lifecycle'
import { claimLocks } from './locks'
import type { observeClient } from './client'
import type { ServerObservations } from './trace'
import { validMetrics } from './metrics'
import { withAttempt, type State } from './attempt'

const { values, positionals } = parseArgs({ allowPositionals: true, options: { manifest: { type: 'string' }, 'execute-reviewed': { type: 'string' }, trial: { type: 'string' } } })
type ClientReport = ReturnType<ReturnType<typeof observeClient>['report']> & { metrics: { overflow: boolean } }
type ServerReport = ReturnType<ServerObservations['report']> & { metrics: { overflow: boolean } }

async function execute(): Promise<void> {
  if (positionals.length !== 1 || positionals[0] !== 'run' || !values.manifest || !values.trial) throw new Error('Only run with one explicit fixed --trial is allowed')
  const manifest = within(outputRoot, values.manifest)
  const raw = await readFile(manifest, 'utf8')
  const plan: ObserverPlan = JSON.parse(raw)
  validateObserverPlan(plan, raw, values['execute-reviewed'])
  if (path.dirname(manifest) !== plan.out || within(outputRoot, plan.out) !== plan.out || path.resolve(plan.harness.root) !== harnessRoot) throw new Error('Manifest/output must belong to this observer worktree')
  within(harnessRoot, await realpath(plan.out))
  await frozen(plan)
  // Both selected CLI implementations have identical load protocol/source; phase log boundaries are not inferred from HTTP counts.
  const loadTrees = await Promise.all([plan.baseline, plan.candidate].map((source) => git(source.root, ['ls-tree', '-r', 'HEAD', '--', 'apps/server/src/cli/load'])))
  if (loadTrees[0] !== loadTrees[1]) throw new Error('Observer requires the same reviewed load CLI tree for both versions')
  const locks: string[] = []
  for (const trusted of plan.trusted) {
    const raw = await readFile(trusted.file, 'utf8')
    if (digest(raw) !== trusted.sha256) throw new Error('Trusted prior manifest digest changed')
    const previous: Plan = JSON.parse(raw)
    if (previous.runId !== plan.runId || previous.resourceId !== plan.resourceId || previous.seedNow !== plan.seedNow || JSON.stringify(previous.volumes) !== JSON.stringify(plan.volumes) || JSON.stringify(previous.baseline) !== JSON.stringify(plan.baseline) || JSON.stringify(previous.candidate) !== JSON.stringify(plan.candidate) || path.dirname(trusted.file) !== previous.out) throw new Error('Trusted manifest does not own these exact snapshots/sources')
    locks.push(path.join(previous.out, 'execution.lock'))
  }
  locks.push(path.join(plan.out, 'execution.lock'))
  const owner = JSON.stringify({ pid: process.pid, nonce: randomUUID(), kind: 'observer', manifestSha256: digest(raw), startedAt: new Date().toISOString() })
  const release = await claimLocks(locks, owner)
  try {
    const trial = plan.trials.find((item) => item.id === values.trial)
    if (!trial) throw new Error('Unknown fixed diagnostic trial')
    const stateFile = path.join(plan.out, 'trials.json')
    await withAttempt({ trial, trials: plan.trials, source: plan[trial.version], manifestSha256: digest(raw),
      readState: async (): Promise<State> => { try { return await json(stateFile) } catch (error: any) { if (error.code === 'ENOENT') return {}; throw error } },
      writeState: (state) => save(stateFile, state), writeSummary: (value) => save(path.join(plan.out, 'summary.json'), value), now: () => new Date().toISOString(),
    }, async (attempt) => {
      attempt.stage = 'port-preflight'
      await freePort()
      const dbs = new Databases(plan, adminUrl(process.env.FINISH_LOAD_ADMIN_URL))
      try {
        attempt.stage = 'database-connect'
        await dbs.client.connect()
        // Fresh guards for ALL six names, including the two sealed originals and snapshots in each volume.
        const guarded = []
        attempt.stage = 'ownership-preflight'
        for (const volume of plan.volumes) for (const name of [volume.seed, volume.snapshot, volume.work]) {
          if (!await dbs.own(name)) throw new Error('Owned synthetic database is missing')
          await dbs.idle(name)
          const row = (await dbs.client.query('select datallowconn from pg_database where datname=$1', [name])).rows[0]
          if (row.datallowconn !== (name === volume.work)) throw new Error('Owned database seal differs from reviewed prepared state')
          guarded.push({ name, marker: dbs.marker(name), idle: true, allowConnections: row.datallowconn })
        }
        const volume = plan.volumes.find((item) => item.tasks === 20000)!
        const original: Fingerprint = await json(path.join(plan.out, '20k/original-fingerprint.json'))
        const prepared = await json(path.join(plan.out, '20k/prepared.json'))
        if (!process.env.FINISH_SNAPSHOT_SHA256 || original.sha256 !== process.env.FINISH_SNAPSHOT_SHA256 || original.tables.length !== 38 || original.sequences.length !== 2 || !prepared.sealed || !prepared.verifiedRestore || prepared.snapshot !== volume.snapshot || prepared.fingerprint !== original.sha256) throw new Error('Immutable20k prepared proof missing')
        attempt.guarded = guarded; attempt.locks = locks.length
        attempt.stage = 'restore'
        const restored = await dbs.restore(volume, original)
        attempt.restoredFingerprint = restored.sha256
        const directory = within(plan.out, path.join(plan.out, trial.id))
        await mkdir(directory) // no recursive replacement/retry directory
        let server: OwnedChild | undefined
        let warm: ClientReport | undefined
        let client: ClientReport | undefined
        let envelope: Envelope | undefined
        let failed = false
        try {
          attempt.stage = 'profile'
          server = await startServer(plan[trial.version], directory, dbs.url(volume.work), plan.diagnostic.nonce)
          attempt.pid = server.process.pid
          attempt.warm = await child(plan[trial.version].root, 'warm', path.join(directory, 'warm.json'), ['--trace-nonce', plan.diagnostic.nonce], undefined, 60_000)
          warm = await json(path.join(directory, 'warm.json.observer.json'))
          attempt.quietSamples = await quiet()
          envelope = await child(plan[trial.version].root, 'profile', path.join(directory, 'profile.json'), ['--trace-nonce', plan.diagnostic.nonce, '--kind', trial.kind, '--pid', String(server.process.pid)], undefined, 360_000)
          client = await json(path.join(directory, 'profile.json.observer.json'))
          attempt.metrics = envelope
          await frozen(plan)
        } catch { failed = true; attempt.failure = 'Diagnostic child/profile failed; inspect redacted artifacts' }
        finally {
          if (server) { await stop(server); if (await server.finished !== 0) failed = true }
          attempt.serverStopped = true
          if (server && envelope && warm && client) {
            const report: ServerReport = await json(path.join(directory, 'server-pid.json.observer.json'))
            const verdict = evaluate(trial, envelope)
            const diagnosticFailures = coverage(trial, [...warm.requests, ...client.requests], report, [...warm.failures, ...client.failures], warm.metrics.overflow || client.metrics.overflow)
            const phases = trial.kind === 'full' ? ['startup', 'run'] : ['measure']
            if (!validMetrics(warm.metrics, ['warm']) || !validMetrics(client.metrics, phases) || !validMetrics(report.metrics, ['warm', ...phases])) diagnosticFailures.push('missing-or-invalid-process-metrics')
            attempt.verdict = { ...verdict, pass: !failed && verdict.pass && diagnosticFailures.length === 0, diagnosticFailures }
          } else attempt.verdict = { pass: false, failures: ['Incomplete diagnostic artifacts'] }
        }
        if (!attempt.verdict?.pass) throw new Error('Diagnostic failed; no automatic retry or next profile')
      } finally { await dbs.client.end() }
    })
    console.log(JSON.stringify({ completedDiagnostic: trial.id, pass: true, serverStopped: true }))
  } finally { await release() }
}
try { await execute() } catch { console.error('Observer stopped; inspect redacted artifacts and preserve failed state'); process.exitCode = 1 }
