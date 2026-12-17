// Test-support child only; imports the selected frozen worktree's actual app/CLI. No env file.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { BASE, POLICY, PORT, type Envelope } from '../finish-load/contract'
import { runWarm, saveWarmDiagnostic } from '../finish-load/warm'
import { observeClient } from './client'
import { processMetrics } from './metrics'
import { observePool } from './pg'
import { rawEntry, serverHooks } from './server'
import { ServerObservations, validNonce } from './trace'

const { values } = parseArgs({ options: { mode: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' }, kind: { type: 'string' }, pid: { type: 'string' }, nonce: { type: 'string' }, 'trace-nonce': { type: 'string' } } })
if (!values.root || !values.mode || !values.out || !values['trace-nonce'] || !validNonce(values['trace-nonce'])) throw new Error('Exact observer child identity required')
const root = path.resolve(values.root)
const out = path.resolve(values.out)
const traceNonce = values['trace-nonce']
const source = <T>(relative: string): Promise<T> => import(pathToFileURL(path.join(root, 'apps/server/src', relative)).href) as Promise<T>
const save = (file: string, value: unknown) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function server(): Promise<void> {
  const url = new URL(process.env.FINISH_LOAD_DB_URL ?? '')
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port !== '5433' || url.pathname !== '/tasks_load_finish_review_demo_20k_work' || url.search || url.hash || !values.nonce) throw new Error('Observer only admits exact owned20k workDB and nonce')
  const { createDb } = await source<typeof import('../../db/client')>('db/client.ts')
  const { loadConfig } = await source<typeof import('../../config')>('config.ts')
  const { buildApp } = await source<typeof import('../../app')>('app.ts')
  const metrics = processMetrics()
  const observations = new ServerObservations(traceNonce)
  observations.onPhase = (phase) => metrics.mark(phase)
  const handle = createDb(url.toString())
  const restorePool = observePool(handle.pool, observations)
  const config = loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(PORT), PUBLIC_URL: BASE, DATABASE_URL: url.toString(), FILE_STORAGE: 'local', FILE_STORAGE_DIR: path.join(path.dirname(out), 'files'), HELP_TOURS: 'false' })
  const app = buildApp(config, { db: handle.db, schedule: POLICY.schedule })
  serverHooks(app, observations)
  let restoreEntry: (() => void) | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    try { await app.close() } finally {
      try { await handle.close() } finally {
        restoreEntry?.(); restorePool()
        try { await save(`${out}.observer.json`, { ...observations.report(), metrics: metrics.close() }) }
        finally { if (process.connected) process.disconnect?.() }
      }
    }
  })()
  const stop = () => { void close().catch(() => { process.exitCode = 1; process.disconnect?.() }) }
  process.on('message', (message: unknown) => { if (message && typeof message === 'object' && 'stop' in message && message.stop === values.nonce) stop() })
  process.on('disconnect', stop); process.once('SIGTERM', stop)
  try {
    await app.ready(); restoreEntry = rawEntry(app, observations)
    await app.listen({ host: '127.0.0.1', port: PORT })
    const identity = { pid: process.pid, nonce: values.nonce, root, port: PORT, database: url.pathname.slice(1), startedAt: new Date().toISOString(), schedule: POLICY.schedule }
    await save(out, identity); process.send?.({ ready: identity })
  } catch { await close(); throw new Error('Observer server could not start') }
}

async function client(): Promise<void> {
  const { Api, cookieOf } = await source<typeof import('../../cli/load/http')>('cli/load/http.ts')
  const metrics = processMetrics()
  // runWarm already validates each reply; no second JSON gate is added to warm.
  const observer = observeClient(Api, traceNonce, PORT, values.mode === 'warm' ? null : undefined)
  const Native = globalThis.WebSocket
  if (values.mode === 'profile') {
    const { reactionsTo } = await source<typeof import('../../cli/load/reactions')>('cli/load/reactions.ts')
    globalThis.WebSocket = class extends Native {
      constructor(...args: ConstructorParameters<typeof Native>) {
        super(...args)
        this.addEventListener('message', (message) => {
          try {
            const event = JSON.parse(String(message.data)) as Parameters<typeof reactionsTo>[0]
            if (!event || typeof event.type !== 'string') throw new Error('Invalid event')
            const reaction = reactionsTo(event)
            const ordinary = (event.type === 'task.changed' && !!event.task) || event.type === 'task.removed'
            if (ordinary) observer.probe.ordinaryEvents++
            if (reaction.workspace) {
              observer.probe.workspaceTriggers++
              if (ordinary) observer.probe.ordinaryWorkspaceTriggers++
              if (event.type === 'tasks.resync' || event.type === 'directory.changed') observer.probe.allowedWorkspaceTriggers++
            }
          } catch { observer.probe.wsJsonErrors++ }
        })
      }
    }
  }
  try {
    if (values.mode === 'warm') {
      observer.phase('warm'); metrics.mark('warm')
      const result = await runWarm({ api: new Api(BASE), cookieOf, now: () => performance.now(), sleep,
        writeDiagnostic: (value) => saveWarmDiagnostic(`${out}.diagnostic.json`, value) })
      await save(out, result)
    } else {
      const { parseRunArgs, parseMeasureArgs } = await source<typeof import('../../cli/load/args')>('cli/load/args.ts')
      const { processCpuSeconds } = await source<typeof import('../../cli/load/cpu')>('cli/load/cpu.ts')
      const pid = Number(values.pid)
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Exact owned server PID required')
      const before = await processCpuSeconds(pid); const started = performance.now()
      let report: Envelope['report']
      if (values.kind === 'measure') {
        const { measure } = await source<typeof import('../../cli/load/measurer')>('cli/load/measurer.ts')
        observer.phase('measure'); metrics.mark('measure')
        report = await measure({ ...parseMeasureArgs(['--base', BASE, '--runs', '20']), logins: ['owner', 'emp001'] })
      } else if (values.kind === 'full') {
        const { runLoad } = await source<typeof import('../../cli/load/runner')>('cli/load/runner.ts')
        let boundaries = 0
        observer.phase('startup'); metrics.mark('startup')
        report = await runLoad({ ...parseRunArgs(['--base', BASE, '--clients', '100', '--seconds', '60', '--server-pid', String(pid), '--full']), log: () => {
          if (++boundaries === 2) { observer.phase('run'); metrics.mark('run') }
        } })
        if (boundaries !== 2) observer.failures.add('runner-phase-boundary')
      } else throw new Error('Only full/measure diagnostic phases allowed')
      const after = await processCpuSeconds(pid); const wallSeconds = (performance.now() - started) / 1000
      const seconds = before === null || after === null ? null : after - before
      await save(out, { report, probe: observer.probe, serverCpu: { seconds, wallSeconds, percentOfOneCore: seconds === null ? null : seconds / wallSeconds * 100 } } satisfies Envelope)
    }
  } finally {
    observer.close(); globalThis.WebSocket = Native
    await save(`${out}.observer.json`, { ...observer.report(), metrics: metrics.close() })
  }
}
try {
  if (values.mode === 'server') await server()
  else if (values.mode === 'warm' || values.mode === 'profile') await client()
  else throw new Error('Unknown observer child mode')
} catch {
  console.error(JSON.stringify({ failed: values.mode, reason: 'Observer child failed; inspect only redacted artifacts' }))
  process.exitCode = 1
  if (process.connected) process.disconnect?.()
}
