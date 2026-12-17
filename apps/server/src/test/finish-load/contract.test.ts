import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { adminUrl, BASE, BASELINE_SHA, databaseNames, digest, emptyProbe, evaluate, makePlan, planText, saveOwnedChildMetadata, validatePlan, within, type Envelope } from './contract'
import type { RunReport } from '../../cli/load/runner'
import type { MeasureReport } from '../../cli/load/measurer'

const plan = () => makePlan({ runId: 'review_20261105', resourceId: 'unit-only-no-resources', now: new Date('2026-11-05T15:00:00Z'), harness: { root: path.resolve('tm-finish-k-load'), sha: 'a'.repeat(40) }, baseline: { root: path.resolve('tm-finish-baseline'), sha: BASELINE_SHA }, candidate: { root: path.resolve('tm-finish-integration'), sha: 'b'.repeat(40) }, out: path.resolve('.tmp/finish-load/review_20261105') })
const ms = (count = 60) => ({ count, min: 1, avg: 2, p50: 2, p95: 3, max: 4 })
function goodRun(): Envelope {
  const address = (label: string) => ({ label, requests: 10, perMinute: 10, errors: 0, avgBytes: 100, ms: ms(10), unfinished: 0, longestWaitMs: null })
  const reload = () => ({ triggerEvents: 0, reloads: 0, perTriggerEvent: null, perAction: 0, eventToScreenMs: ms(0) })
  const report: RunReport = {
    base: BASE, startedAt: '2026-11-05T15:00:00Z', options: { clients: 10, seconds: 60, actionsPerSecond: 1, owner: 'owner' }, clients: Array.from({ length: 10 }, (_, i) => ({ login: i === 0 ? 'owner' : `emp${i}`, level: i === 0 ? 0 : 3 })),
    actions: { sent: 60, ok: 60, unanswered: 0, skipped: 0, failures: {}, byKind: { message: { sent: 20, ok: 20 }, edit: { sent: 20, ok: 20 }, create: { sent: 10, ok: 10 }, complete: { sent: 10, ok: 10 } } },
    events: { total: 60, byType: { 'task.changed': 60 } }, addresses: [address('PATCH /api/tasks/:id')], start: ['/api/workspace', '/api/chats/unread', '/api/notifications/unread'].map(address), reloads: { list: reload(), unread: reload(), bell: reload() },
    actionToEvent: { pairs: 60, recipientsPerAction: 1, actionsWithoutEvent: 0, ms: ms() }, server: { pid: 123, cpuSeconds: 1, wallSeconds: 60, cpuPercentOfOneCore: 1.67, logicalCores: 4 }, machine: { cores: 4, busyBeforePercent: 10, busyDuringPercent: 50 }, seconds: { window: 60, total: 62 }, unfinished: 0, socketsLost: 0,
  }
  return { report, probe: { ...emptyProbe(), ordinaryEvents: 60 }, serverCpu: { seconds: 1, wallSeconds: 62, percentOfOneCore: 1.6 } }
}
function goodMeasure(): Envelope {
  const report: MeasureReport = { base: BASE, startedAt: '2026-11-05T15:00:00Z', runs: 20, machine: { cores: 4, busyBeforePercent: 10, busyDuringPercent: 30 }, people: ['owner', 'emp001'].map((login) => ({ login, role: login === 'owner' ? 'owner' : 'member', tasks: 1500, endpoints: ['/api/workspace', '/api/chats/unread', '/api/notifications/unread'].map((endpoint) => ({ path: endpoint, status: 200, bytes: 1000, gzipBytes: 500, coldMs: 4, ms: ms(20), facts: 'valid JSON identity/data', errors: 0 })) })) }
  return { report, probe: emptyProbe(), serverCpu: { seconds: 1, wallSeconds: 62, percentOfOneCore: 1.6 } }
}

describe('finite reviewed load resource contract', () => {
  it('stops its live owned Node child when the exclusive metadata write fails', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'tm-finish-load-metadata-'))
    const metadata = within(directory, path.join(directory, 'process.json'))
    await writeFile(metadata, 'existing metadata', { flag: 'wx' })
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},2000)'], { windowsHide: true, stdio: 'ignore' })
    const exited = once(child, 'exit')
    let stopped = false
    try {
      await once(child, 'spawn')
      expect(child.pid).toBeGreaterThan(0)
      expect(child.exitCode).toBeNull()
      let original: unknown
      const failure = await saveOwnedChildMetadata(async () => {
        try { await writeFile(metadata, 'new metadata', { flag: 'wx' }) } catch (error) { original = error; throw error }
      }, async () => {
        stopped = true
        child.kill('SIGTERM')
        await exited
      }).catch((error: unknown) => error)
      expect((original as NodeJS.ErrnoException).code).toBe('EEXIST')
      expect(failure).toBe(original)
      expect(stopped).toBe(true)
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
      await unlink(metadata)
      await rmdir(directory) // Only this known empty scratch directory; never recursive.
    }
  })

  it('preserves the original write error and its cleanup error together', async () => {
    const original = new Error('metadata ENOSPC')
    const cleanup = new Error('log ENOSPC after child exit')
    const failure = await saveOwnedChildMetadata(async () => { throw original }, async () => { throw cleanup }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([original, cleanup])
    expect((failure as AggregateError).cause).toBe(original)
    expect((failure as AggregateError).message).toContain(original.message)
    expect((failure as AggregateError).message).toContain(cleanup.message)
  })

  it('plans exactly12profiles,100totalpeople and the existing explicit full flags', () => {
    const value = plan()
    expect(value.trials).toHaveLength(12)
    expect(new Set(value.trials.map((trial) => trial.id)).size).toBe(12)
    expect(value.policy).toMatchObject({ staff: 99, totalPeople: 100, months: 12, warmSeconds: 25, warmMaxSeconds: 30, schedule: false })
    expect(value.trials.filter((trial) => trial.kind === 'full').every((trial) => trial.argv.includes('--full') && trial.argv.includes('100'))).toBe(true)
    expect(value.trials.filter((trial) => trial.kind === 'measure').every((trial) => trial.argv.at(-1) === '20')).toBe(true)
    expect(value.volumes.map((volume) => volume.tasks)).toEqual([10_000, 20_000])
    expect(value.volumes.flatMap((volume) => [volume.seed, volume.snapshot, volume.work]).every((name) => name.startsWith('tasks_load_finish_review_20261105_') && name.length < 64)).toBe(true)
  })

  it.each(['../tasks', 'tasks;drop_database', 'A', '', 'a'.repeat(19)])('rejects an unsafe run resource name %j', (runId) => {
    expect(() => databaseNames(runId, 10_000)).toThrow()
  })

  it.each(['postgres://unit:unit@127.0.0.1:5432/postgres', 'postgres://unit:unit@server:5433/postgres', 'postgres://unit:unit@127.0.0.1:5433/tasks', 'postgres://unit:unit@127.0.0.1:5433/postgres?options=x', undefined])('rejects unintended Postgres target %j', (url) => {
    expect(() => adminUrl(url)).toThrow()
  })

  it('accepts only explicit local5433postgres and strictly contained output paths', () => {
    expect(adminUrl('postgres://unit:unit@127.0.0.1:5433/postgres').port).toBe('5433')
    const root = path.resolve('owned')
    expect(within(root, path.join(root, 'run', 'report.json'))).toBe(path.join(root, 'run', 'report.json'))
    expect(() => within(root, root)).toThrow()
    expect(() => within(root, path.join(root, '../other/report.json'))).toThrow()
  })

  it('requires the exact manifest digest and refuses a widened fixed trial even with its new digest', () => {
    const value = plan()
    const raw = planText(value)
    expect(() => validatePlan(value, raw, digest(raw))).not.toThrow()
    expect(() => validatePlan(value, raw, undefined)).toThrow('execute-reviewed')
    expect(() => validatePlan(value, raw, '0'.repeat(64))).toThrow('execute-reviewed')
    value.trials[0]!.argv.push('--full')
    const changed = planText(value)
    expect(() => validatePlan(value, changed, digest(changed))).toThrow('fixed load contract')
  })

  it('requires the explicit 30-second warm maximum in a newly reviewed manifest', () => {
    const value = structuredClone(plan())
    const policy = value.policy as { warmMaxSeconds?: number }
    delete policy.warmMaxSeconds
    let raw = planText(value)
    expect(() => validatePlan(value, raw, digest(raw))).toThrow('fixed load contract')
    policy.warmMaxSeconds = 35
    raw = planText(value)
    expect(() => validatePlan(value, raw, digest(raw))).toThrow('fixed load contract')
  })
})

describe('report gate checks data rather than CLIexit0', () => {
  const trial = plan().trials.find((item) => item.kind === 'smoke')!
  it('accepts a complete clean report with ordinary events and zero workspace reloads', () => {
    expect(evaluate(trial, goodRun())).toEqual({ pass: true, failures: [], noisy: false })
  })

  it.each(['httpJsonErrors', 'wsJsonErrors', 'http5xx', 'ordinaryWorkspaceTriggers'] as const)('rejects observed %s even when every HTTP request returned200', (key) => {
    const envelope = goodRun()
    envelope.probe[key] = 1
    expect(evaluate(trial, envelope).pass).toBe(false)
  })

  it.each(['unfinished', 'socketsLost'] as const)('rejects %s', (key) => {
    const envelope = goodRun()
    ;(envelope.report as RunReport)[key] = 1
    expect(evaluate(trial, envelope).pass).toBe(false)
  })

  it('rejects failed/unevented actions and non-resync workspace work', () => {
    for (const change of [(report: RunReport) => { report.actions.failures['500'] = 1 }, (report: RunReport) => { report.actionToEvent.actionsWithoutEvent = 1 }, (report: RunReport) => { report.reloads.list.triggerEvents = 1 }, (report: RunReport) => { report.addresses[0]!.errors = 1 }]) {
      const envelope = goodRun()
      change(envelope.report as RunReport)
      expect(evaluate(trial, envelope).pass).toBe(false)
    }
  })

  it('allows a measured resync reload while preserving zero ordinary workspace triggers', () => {
    const envelope = goodRun()
    envelope.probe.workspaceTriggers = envelope.probe.allowedWorkspaceTriggers = 2
    ;(envelope.report as RunReport).reloads.list.triggerEvents = 2
    ;(envelope.report as RunReport).reloads.list.reloads = 1
    expect(evaluate(trial, envelope).pass).toBe(true)
  })

  it('marks busy/unknownCPU invalid and requires a real serverPID measurement', () => {
    for (const cpu of [41, null]) {
      const envelope = goodRun()
      envelope.report.machine.busyBeforePercent = cpu
      expect(evaluate(trial, envelope)).toMatchObject({ pass: false, noisy: true })
    }
    const envelope = goodRun()
    envelope.serverCpu.seconds = null
    expect(evaluate(trial, envelope).pass).toBe(false)
  })

  it('requires complete20-runJSONfacts/bytes/timing for both measured roles', () => {
    const measureTrial = plan().trials.find((item) => item.kind === 'measure')!
    expect(evaluate(measureTrial, goodMeasure()).pass).toBe(true)
    const envelope = goodMeasure()
    ;(envelope.report as MeasureReport).people[0]!.endpoints[0]!.facts = null
    expect(evaluate(measureTrial, envelope).pass).toBe(false)
    expect(evaluate(measureTrial, {} as Envelope).pass).toBe(false)
  })
})
