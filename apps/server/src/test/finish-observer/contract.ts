import path from 'node:path'
import { digest, makePlan, POLICY, type Plan, type Trial, type Version } from '../finish-load/contract'
import { CAPS, CATEGORIES, ENDPOINTS, HEADER, validNonce } from './trace'
import type { ClientTrace } from './client'
import type { ServerObservations } from './trace'

export const RESOURCE_ID = process.env.FINISH_RESOURCE_ID ?? '10000000-0000-4000-8000-000000000001'
export const CANDIDATE_SHA = process.env.FINISH_CANDIDATE_SHA ?? 'd'.repeat(40)
export const TRUSTED_DIGESTS = process.env.FINISH_MANIFEST_DIGESTS?.split(',') ?? ['1', '2', '3', '4'].map(n => n.repeat(64))
export type ObserverPlan = Omit<Plan, 'format'> & {
  format: 2
  trusted: { file: string; sha256: string }[]
  diagnostic: { nonce: string; header: string; caps: typeof CAPS; categories: typeof CATEGORIES; endpoints: typeof ENDPOINTS; attemptsPerProfile: 1; replacesNominal: false }
}
export function makeObserverPlan(input: { original: Plan; harness: Version; out: string; nonce: string; trusted: ObserverPlan['trusted'] }): ObserverPlan {
  const original = input.original
  if (original.runId !== 'review_demo' || original.resourceId !== RESOURCE_ID || original.candidate.sha !== CANDIDATE_SHA || original.createdAt !== (process.env.FINISH_CREATED_AT ?? '2025-01-01T00:00:00.000Z') || !validNonce(input.nonce)) throw new Error('Only the reviewed synthetic resource/source identity is allowed')
  const fixed = makePlan({ ...original, now: new Date(original.createdAt), harness: input.harness, out: input.out })
  if (TRUSTED_DIGESTS.length !== 4 || !TRUSTED_DIGESTS.every(value => /^[a-f0-9]{64}$/.test(value)) || JSON.stringify(input.trusted.map((x) => x.sha256)) !== JSON.stringify(TRUSTED_DIGESTS) || new Set(input.trusted.map((x) => path.resolve(x.file))).size !== 4) throw new Error('Exactly four trusted prior manifests are required')
  return { ...fixed, format: 2, trials: fixed.trials.filter((trial) => trial.volume === 20000 && ['full', 'measure'].includes(trial.kind)),
    trusted: input.trusted, diagnostic: { nonce: input.nonce, header: HEADER, caps: CAPS, categories: CATEGORIES, endpoints: ENDPOINTS, attemptsPerProfile: 1, replacesNominal: false } }
}
export function validateObserverPlan(value: ObserverPlan, raw: string, approved: string | undefined): void {
  if (!approved || approved !== digest(raw)) throw new Error('Exact reviewed observer manifest digest is required')
  const expected = makeObserverPlan({ original: value as unknown as Plan, harness: value.harness, out: value.out, nonce: value.diagnostic.nonce, trusted: value.trusted })
  if (JSON.stringify(value) !== JSON.stringify(expected) || JSON.stringify(value.policy) !== JSON.stringify(POLICY)) throw new Error('Observer manifest differs from fixed four-profile contract')
}

type ServerReport = ReturnType<ServerObservations['report']> & { metrics: { overflow: boolean } }
export function coverage(trial: Trial, clients: ClientTrace[], server: ServerReport, clientFailures: string[], clientMetricsOverflow = false): string[] {
  const failures = new Set([...clientFailures, ...server.failures])
  const require = (condition: boolean, reason: string) => { if (!condition) failures.add(reason) }
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
  const unique = new Map(server.requests.map((row) => [row.id, row]))
  require(server.requests.length > 0 && unique.size === server.requests.length && clients.length === unique.size, 'missing-or-duplicate-match')
  require(clients.length <= CAPS.requests && new Set(clients.map((row) => row.id)).size === clients.length, 'client-cap-or-duplicate')
  require(!clientMetricsOverflow && !server.metrics.overflow, 'metrics-overflow')
  const warm = clients.filter((row) => row.phase === 'warm')
  require(warm.length === 150, 'warm-coverage')
  for (const login of ['owner', 'emp001']) for (const endpoint of ENDPOINTS.slice(0, 3)) require(warm.filter((row) => row.login === login && row.endpoint === endpoint).length === 25, 'warm-role-endpoint-coverage')
  if (trial.kind === 'measure') {
    require(clients.length === 276 && server.upgrades === 0, 'measure-http-ws-count')
    for (const login of ['owner', 'emp001']) for (const endpoint of ENDPOINTS.slice(0, 3)) require(clients.filter((row) => row.phase === 'measure' && row.login === login && row.endpoint === endpoint).length === 21, 'measure-role-endpoint-coverage')
  } else {
    require(server.upgrades === 100, 'full-upgrade-count')
    const start = clients.filter((row) => row.phase === 'startup')
    require(start.length === 300 && new Set(start.map((row) => row.login)).size === 100, 'full-startup-count')
    for (const endpoint of ENDPOINTS.slice(0, 3)) require(start.filter((row) => row.endpoint === endpoint).length === 100, 'full-startup-endpoint')
    require(clients.filter((row) => row.phase === 'run' && row.endpoint === 'POST /api/tasks').length === 6, 'full-create-count')
    require(clients.filter((row) => row.phase === 'run' && !row.endpoint.startsWith('GET')).length === 60, 'full-action-count')
  }
  for (const client of clients) {
    const row = unique.get(client.id)
    require(Boolean(row) && row!.phase === client.phase && row!.endpoint === client.endpoint && row!.status === client.status, 'request-match')
    const order = [client.enqueue, client.socket, client.writeFinish, client.headers, client.bodyEnd, client.nativeReplyResolved, ...(client.phase === 'warm' ? [] : [client.gateStart, client.gateEnd]), client.complete]
    require(order.every(finite) && order.every((n, i) => !i || n! >= order[i - 1]!), 'client-timeline')
    require(finite(client.originalReplyMs) && client.originalReplyMs > 0 && client.status! >= 200 && client.status! < 300, 'client-result')
    if (!row) continue
    const timeline = [row.raw, row.afterAuthAndEarlyHooks, row.preHandler, row.preSerialization, row.onSend, row.finish]
    require(timeline.every(finite) && timeline.every((n, i) => !i || n! >= timeline[i - 1]!), 'server-timeline')
    require(row.queries.some((q) => q.category === 'auth'), 'missing-http-auth-query')
    require(row.acquires.length > 0, 'missing-http-pool-acquire')
    // afterCommit's fire-and-forget delivery may inherit this ancestry beyond response.finish.
    // Preserve those spans; they are not handler-exclusive time and must not be added to response wall.
    for (const span of [...row.queries, ...row.acquires]) require(finite(span.start) && finite(span.end) && span.start >= 0 && span.end >= span.start && !span.failed && span.ancestry !== 'unfinished-response', 'query-acquire-interval')
  }
  return [...failures]
}
