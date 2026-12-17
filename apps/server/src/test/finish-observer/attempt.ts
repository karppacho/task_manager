import type { Trial, Version } from '../finish-load/contract'

export interface Attempt {
  status: 'pending' | 'finished'
  startedAt: string
  finishedAt?: string
  trial: Trial
  source: Version
  manifestSha256: string
  verdict: { pass: boolean; [key: string]: unknown }
  [key: string]: any
}
export type State = Record<string, Attempt>
interface Options {
  trial: Trial
  trials: Trial[]
  source: Version
  manifestSha256: string
  readState(): Promise<State>
  writeState(state: State): Promise<void>
  writeSummary(summary: unknown): Promise<void>
  now(): string
}

// The durable pending reservation precedes EVERY port/DB/preflight/restore action in work.
// A crash leaves pending on disk; any callback failure becomes finished+failed before it escapes.
export async function withAttempt(options: Options, work: (attempt: Attempt) => Promise<void>): Promise<void> {
  const state = await options.readState()
  if (state[options.trial.id] || Object.values(state).some((item) => item.status !== 'finished' || !item.verdict?.pass)) throw new Error('One attempt per diagnostic profile; first failure stops this plan')
  const attempt: Attempt = { status: 'pending', startedAt: options.now(), trial: options.trial, source: options.source, manifestSha256: options.manifestSha256, verdict: { pass: false } }
  state[options.trial.id] = attempt
  // If this fails, work is NEVER called. In particular no work database can have been dropped.
  await options.writeState(state)
  let failed = false
  let original: unknown
  try {
    await work(attempt)
    if (!attempt.verdict.pass) throw new Error('Diagnostic failed; no automatic retry or next profile')
  } catch (error) {
    failed = true; original = error
    attempt.failure = 'Diagnostic preparation/profile/cleanup failed; inspect redacted artifacts'
    attempt.verdict = { ...attempt.verdict, pass: false }
  }
  attempt.status = 'finished'; attempt.finishedAt = options.now()
  const saveErrors: unknown[] = []
  const summary = () => ({ diagnosticOnly: true, replacesNominal: false, expected: 4, completed: Object.values(state).filter((item) => item.status === 'finished' && item.verdict.pass).length,
    complete: options.trials.every((item) => state[item.id]?.status === 'finished' && state[item.id]!.verdict.pass), trials: state })
  const persistenceFailed = (error: unknown) => {
    saveErrors.push(error); attempt.verdict = { ...attempt.verdict, pass: false }
    attempt.failure = 'Diagnostic metadata persistence failed'
  }
  // Summary is written BEFORE the final atomic state commit. A summary failure can never leave pass:true on disk.
  // On a final atomic write failure, the earlier durable pending reservation remains and blocks all later profiles.
  try { await options.writeSummary(summary()) } catch (error) { persistenceFailed(error) }
  try {
    await options.writeState(state)
  } catch (error) {
    persistenceFailed(error)
    // Best-effort failure summary only; never repeat work, restore, or the final state commit.
    try { await options.writeSummary(summary()) } catch (error) { saveErrors.push(error) }
  }
  if (saveErrors.length) throw new AggregateError([...(failed ? [original] : []), ...saveErrors], 'Diagnostic attempt persistence failed')
  if (failed) throw original
}
