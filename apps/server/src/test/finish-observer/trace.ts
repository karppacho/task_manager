// Bounded, redacted test-only observations. No raw URL, SQL, headers, bodies or error strings.
import { AsyncLocalStorage } from 'node:async_hooks'

export const HEADER = 'x-tm-diagnostic-id'
export const PHASES = ['warm', 'startup', 'run', 'measure'] as const
export type Phase = typeof PHASES[number]
export const CATEGORIES = ['auth', 'directory', 'tasks', 'counters', 'unread', 'messages', 'attachments', 'notifications', 'transaction'] as const
export type Category = typeof CATEGORIES[number]
export const CAPS = { requests: 4000, queries: 50000, perRequestQueries: 256 } as const
export const ENDPOINTS = ['GET /api/workspace', 'GET /api/chats/unread', 'GET /api/notifications/unread', 'POST /api/tasks', 'PATCH /api/tasks/:id', 'POST /api/tasks/:id/transition', 'POST /api/chats/:id/messages'] as const
export type Endpoint = typeof ENDPOINTS[number]
export const endpointOf = (method: string, value: string): Endpoint | null => {
  const safe = `${method} ${value.replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi, ':id')}`
  return ENDPOINTS.includes(safe as Endpoint) ? safe as Endpoint : null
}
export function validNonce(value: string): boolean { return /^[a-f0-9]{32}$/.test(value) }
export function parseId(value: unknown, nonce: string): { id: string; phase: Phase } | null {
  if (typeof value !== 'string' || !value.startsWith(`${nonce}:`)) return null
  const match = value.slice(nonce.length + 1).match(/^(warm|startup|run|measure):([1-9][0-9]{0,5})$/)
  return match ? { id: value, phase: match[1] as Phase } : null
}
export interface QueryTrace { category: Category; start: number; end: number; failed: boolean; rowCount: number | null }
export interface AcquireTrace { start: number; end: number; failed: boolean }
export interface ServerTrace {
  id: string; phase: Phase; endpoint: Endpoint; raw: number
  afterAuthAndEarlyHooks?: number; preHandler?: number; preSerialization?: number; onSend?: number
  finish?: number; close?: number; status?: number
  queries: QueryTrace[]; acquires: AcquireTrace[]
}
export interface Context { trace: ServerTrace }
export const context = new AsyncLocalStorage<Context | undefined>()
export class ServerObservations {
  readonly requests: ServerTrace[] = []
  readonly failures = new Set<string>()
  readonly background: Record<string, { count: number; wallMs: number; failed: number }> = {}
  upgrades = 0
  untracedHealth = 0
  private queries = 0
  onPhase: (phase: Phase) => void = () => {}
  constructor(readonly nonce: string, readonly now = () => performance.now()) { if (!validNonce(nonce)) throw new Error('Invalid diagnostic nonce') }
  safe(work: () => void): void { try { work() } catch { this.failures.add('observer-internal') } }
  fail(code: string): void { this.failures.add(code) }
  add(trace: ServerTrace): boolean {
    if (this.requests.length >= CAPS.requests) { this.fail('request-cap'); return false }
    if (this.requests.some((item) => item.id === trace.id)) { this.fail('duplicate-id'); return false }
    this.requests.push(trace); this.onPhase(trace.phase); return true
  }
  query(store: Context | undefined, category: Category, start: number, failed: boolean, rowCount: number | null = null): void {
    const end = this.now()
    if (++this.queries > CAPS.queries) { this.fail('query-cap'); return }
    if (!store) {
      const bucket = this.background[category] ??= { count: 0, wallMs: 0, failed: 0 }
      bucket.count++; bucket.wallMs += end - start; bucket.failed += Number(failed)
    } else if (store.trace.queries.length >= CAPS.perRequestQueries) this.fail('per-request-query-cap')
    else store.trace.queries.push({ category, start, end, failed, rowCount })
  }
  acquire(store: Context | undefined, start: number, failed: boolean): void {
    if (store) {
      if (store.trace.acquires.length >= CAPS.perRequestQueries) this.fail('acquire-cap')
      else store.trace.acquires.push({ start, end: this.now(), failed })
    }
  }
  report() {
    return { requests: this.requests.map((row) => {
      const offset = (value: number | undefined) => value === undefined ? undefined : value - row.raw
      const span = <T extends { start: number; end: number }>(q: T) => ({ ...q, start: q.start - row.raw, end: q.end - row.raw,
        ancestry: row.finish === undefined ? 'unfinished-response' : q.start >= row.finish ? 'post-response' : q.end > row.finish ? 'crosses-response-finish' : 'in-response' })
      return { ...row, entryAtMs: row.raw, raw: 0, afterAuthAndEarlyHooks: offset(row.afterAuthAndEarlyHooks), preHandler: offset(row.preHandler), preSerialization: offset(row.preSerialization),
        onSend: offset(row.onSend), finish: offset(row.finish), close: offset(row.close), queries: row.queries.map(span), acquires: row.acquires.map(span) }
    }), clock: 'each request has server-local millisecond offsets from raw entry; never subtract client and server clocks',
      failures: [...this.failures], upgrades: this.upgrades, untracedHealth: this.untracedHealth,
      backgroundQueries: this.background, backgroundMeaning: 'unattributed WS upgrade and non-HTTP work; not HTTP-exclusive',
      queryWallMeaning: 'driver roundtrip including scheduling; not PostgreSQL execution or CPU',
      acquireMeaning: 'pool acquisition including possible connection establishment', intervals: 'nested and possibly parallel; do not add as exclusive wall time' }
  }
}

// Classification happens only in memory; no SQL text/parameters/hash is retained.
export function categoryOf(input: unknown): Category | null {
  const text = typeof input === 'string' ? input : input && typeof input === 'object' && 'text' in input ? (input as { text: unknown }).text : null
  if (typeof text !== 'string') return null
  if (/^\s*(begin|commit|rollback|savepoint|release)\b/i.test(text)) return 'transaction'
  if (/\b(sessions)\b/i.test(text)) return 'auth'
  if (/\b(notifications|notification_prefs|notification_defaults|push_subscriptions|telegram_links)\b/i.test(text)) return 'notifications'
  // repository.withCounters: four standalone grouped counts. Unread joins chat_reads/chats and is not this shape.
  if (/^\s*select\b/i.test(text) && /\bcount\s*\(/i.test(text) && /\bgroup\s+by\b/i.test(text) && !/\bjoin\b/i.test(text) && /\bfrom\s+"?(tasks|checklist_items|attachments|messages)"?\s+where\b/i.test(text)) return 'counters'
  if (/\b(attachments|attachment_order)\b/i.test(text)) return 'attachments'
  if (/\b(messages|chat_reads|chat_members|chats)\b/i.test(text)) return /^\s*select\b/i.test(text) && /\b(count|last_read_at)\b/i.test(text) ? 'unread' : 'messages'
  if (/\b(tasks|task_events|task_coexecutors|checklist_items|due_change_requests|hot_requests)\b/i.test(text)) return 'tasks'
  if (/\b(users|positions|units|offices)\b/i.test(text)) return 'directory'
  return null
}
