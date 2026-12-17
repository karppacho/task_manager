import { describe, expect, it, vi } from 'vitest'
import type { Trial } from '../finish-load/contract'
import { withAttempt, type State } from './attempt'

const trials: Trial[] = ['first', 'second'].map((id) => ({ id, volume: 20000, version: 'baseline', kind: 'full', argv: [] }))
function storage() {
  let disk: State = {}
  let summary: any
  let ticks = 0
  return {
    get disk() { return disk }, get summary() { return summary },
    options: (trial: Trial) => ({ trial, trials, source: { root: 'baseline', sha: 'a'.repeat(40) }, manifestSha256: 'b'.repeat(64),
      readState: async () => structuredClone(disk), writeState: async (state: State) => { disk = structuredClone(state) },
      writeSummary: async (value: unknown) => { summary = structuredClone(value) }, now: () => new Date(ticks++).toISOString(),
    }),
  }
}

describe('durable attempt reservation before any port/DB action', () => {
  it.each(['early-preflight', 'restore'])('records %s failure and prevents the next profile from reaching its DB callback', async (stage) => {
    const data = storage(); const error = new Error('SECRET driver URL/body')
    const action = vi.fn(async (attempt) => {
      expect(data.disk.first!.status).toBe('pending') // successful durable write must precede work
      expect(data.disk.first!.verdict.pass).toBe(false)
      attempt.stage = stage
      throw error
    })
    await expect(withAttempt(data.options(trials[0]!), action)).rejects.toBe(error)
    expect(data.disk.first).toMatchObject({ status: 'finished', stage, verdict: { pass: false } })
    expect(data.disk.first!.finishedAt).toBeDefined(); expect(data.summary.complete).toBe(false)
    expect(JSON.stringify(data.disk)).not.toContain('SECRET')
    const nextDatabaseAction = vi.fn(async () => {})
    await expect(withAttempt(data.options(trials[1]!), nextDatabaseAction)).rejects.toThrow('first failure stops')
    expect(nextDatabaseAction).not.toHaveBeenCalled(); expect(action).toHaveBeenCalledTimes(1)
  })
  it('cannot reach any DB action when saving the reservation fails', async () => {
    const data = storage(); const work = vi.fn(async () => {})
    const error = new Error('write failure')
    await expect(withAttempt({ ...data.options(trials[0]!), writeState: async () => { throw error } }, work)).rejects.toBe(error)
    expect(work).not.toHaveBeenCalled(); expect(data.disk).toEqual({})
  })
  it('cannot admit the next callback after successful work when only summary persistence fails', async () => {
    const data = storage(); const callback = vi.fn(async (attempt) => { attempt.verdict = { pass: true } })
    await expect(withAttempt({ ...data.options(trials[0]!), writeSummary: async () => { throw new Error('summary I/O') } }, callback)).rejects.toThrow('persistence failed')
    expect(data.disk.first).toMatchObject({ status: 'finished', verdict: { pass: false }, failure: 'Diagnostic metadata persistence failed' })
    const next = vi.fn(async () => {})
    await expect(withAttempt(data.options(trials[1]!), next)).rejects.toThrow('first failure stops')
    expect(next).not.toHaveBeenCalled(); expect(callback).toHaveBeenCalledTimes(1)
  })
  it('retains durable pending after a final atomic state write failure and does not retry work or commit', async () => {
    const data = storage(); const options = data.options(trials[0]!); const callback = vi.fn(async (attempt) => { attempt.verdict = { pass: true } })
    const write = vi.fn(async (state: State) => { if (write.mock.calls.length > 1) throw new Error('atomic rename failed'); await options.writeState(state) })
    await expect(withAttempt({ ...options, writeState: write }, callback)).rejects.toThrow('persistence failed')
    expect(data.disk.first).toMatchObject({ status: 'pending', verdict: { pass: false } })
    expect(data.summary.completed).toBe(0); expect(write).toHaveBeenCalledTimes(2); expect(callback).toHaveBeenCalledTimes(1)
    const next = vi.fn(async () => {})
    await expect(withAttempt(data.options(trials[1]!), next)).rejects.toThrow('first failure stops')
    expect(next).not.toHaveBeenCalled()
  })
  it('preserves the original callback error alongside persistence errors without saving their secret text', async () => {
    const data = storage(); const original = new Error('SECRET work failure'); const persistence = new Error('SECRET summary failure')
    await expect(withAttempt({ ...data.options(trials[0]!), writeSummary: async () => { throw persistence } }, async () => { throw original })).rejects.toMatchObject({ errors: [original, persistence] })
    expect(data.disk.first!.verdict.pass).toBe(false); expect(JSON.stringify(data.disk)).not.toContain('SECRET')
  })
  it('leaves a durable pending attempt blocked after interruption; complete accepted attempts may proceed once', async () => {
    const data = storage(); const first = data.options(trials[0]!)
    const callback = vi.fn(async (attempt) => { attempt.verdict = { pass: true } })
    await withAttempt(first, callback)
    expect(data.disk.first!.status).toBe('finished')
    await expect(withAttempt(first, callback)).rejects.toThrow('One attempt')
    await withAttempt(data.options(trials[1]!), callback)
    expect(data.summary.complete).toBe(true); expect(callback).toHaveBeenCalledTimes(2)
    const interrupted = storage()
    await interrupted.options(trials[0]!).writeState({ first: { status: 'pending', startedAt: 'before crash', trial: trials[0]!, source: first.source, manifestSha256: first.manifestSha256, verdict: { pass: false } } })
    const next = vi.fn(async () => {})
    await expect(withAttempt(interrupted.options(trials[1]!), next)).rejects.toThrow('first failure stops')
    expect(next).not.toHaveBeenCalled()
  })
})
