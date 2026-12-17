import { writeFile } from 'node:fs/promises'
import { POLICY } from './contract'

const LOGINS = ['owner', 'emp001'] as const
const ENDPOINTS = ['/api/workspace', '/api/chats/unread', '/api/notifications/unread'] as const
type Login = typeof LOGINS[number]
type Endpoint = typeof ENDPOINTS[number]
type Failure = 'budget' | 'status' | 'json' | 'request' | 'internal'

export interface WarmDiagnostic {
  format: 1
  outcome: 'success' | 'failed'
  failure: Failure | null
  elapsedSeconds: number
  plannedSeconds: number
  maxSeconds: number
  targetRequests: number
  completedRequests: number
  completedTicks: number
  lastRequest: { login: Login; endpoint: Endpoint; status: number | null; durationMs: number } | null
}

interface Options {
  api: {
    request(method: 'GET', endpoint: Endpoint, options: { cookie: string; timeoutMs: number }): Promise<{ status: number; body: Buffer }>
    close(): void
  }
  cookieOf(login: string): string
  now(): number
  sleep(ms: number): Promise<void>
  writeDiagnostic(value: WarmDiagnostic): Promise<void>
}

const messages: Record<Failure, string> = {
  budget: 'Warmup exceeded the 30-second maximum',
  status: 'Warmup request returned a non-200 status',
  json: 'Warmup response is not valid JSON',
  request: 'Warmup request failed',
  internal: 'Warmup could not complete',
}

class WarmFailure extends Error {
  constructor(readonly reason: Failure) { super(messages[reason]) }
}

// A separate, exclusive file preserves diagnostics even when the success result does not exist.
export const saveWarmDiagnostic = (file: string, value: WarmDiagnostic) =>
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })

export async function runWarm({ api, cookieOf, now, sleep, writeDiagnostic }: Options) {
  const started = now()
  const elapsed = () => now() - started
  const maximum = POLICY.warmMaxSeconds * 1000
  const diagnostic: WarmDiagnostic = {
    format: 1, outcome: 'failed', failure: null, elapsedSeconds: 0,
    plannedSeconds: POLICY.warmSeconds, maxSeconds: POLICY.warmMaxSeconds,
    targetRequests: POLICY.warmSeconds * LOGINS.length * ENDPOINTS.length,
    completedRequests: 0, completedTicks: 0, lastRequest: null,
  }
  const checkBudget = () => { if (elapsed() > maximum) throw new WarmFailure('budget') }
  const sleepUntil = async (deadline: number) => {
    while (now() < deadline) {
      // Timers may wake early; wait again using monotonic time, with no spinning.
      await sleep(Math.max(1, deadline - now()))
      checkBudget()
    }
  }
  try {
    try {
      for (let tick = 0; tick < POLICY.warmSeconds; tick += 1) {
        await sleepUntil(started + tick * 1000)
        for (const login of LOGINS) for (const endpoint of ENDPOINTS) {
          checkBudget()
          const requestStarted = now()
          const last = diagnostic.lastRequest = { login, endpoint, status: null as number | null, durationMs: 0 }
          let reply: { status: number; body: Buffer }
          try { reply = await api.request('GET', endpoint, { cookie: cookieOf(login), timeoutMs: 5000 }) }
          catch { throw new WarmFailure('request') }
          finally { last.durationMs = now() - requestStarted }
          last.status = Number.isInteger(reply.status) && reply.status >= 0 && reply.status <= 599 ? reply.status : null
          diagnostic.completedRequests += 1
          checkBudget()
          if (reply.status !== 200) throw new WarmFailure('status')
          try { JSON.parse(reply.body.toString('utf8')) } catch { throw new WarmFailure('json') }
        }
        diagnostic.completedTicks += 1
      }
      await sleepUntil(started + POLICY.warmSeconds * 1000)
      checkBudget()
      diagnostic.outcome = 'success'
    } catch (error) {
      diagnostic.failure = error instanceof WarmFailure ? error.reason : 'internal'
    }
    diagnostic.elapsedSeconds = elapsed() / 1000
    try { await writeDiagnostic(diagnostic) }
    catch { throw new Error('Warmup diagnostic could not be saved') }
    if (diagnostic.failure) throw new WarmFailure(diagnostic.failure)
    return { seconds: diagnostic.elapsedSeconds, plannedSeconds: POLICY.warmSeconds, maxSeconds: POLICY.warmMaxSeconds, requests: diagnostic.completedRequests, completedTicks: diagnostic.completedTicks }
  } finally { api.close() }
}
