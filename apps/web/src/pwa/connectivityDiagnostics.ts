import type { ConnectivityDiagnosticsInput, ConnectivityEvent } from '@task-manager/shared/model'

type Fields = Omit<ConnectivityEvent, 'kind' | 'at'>
type Sender = (payload: ConnectivityDiagnosticsInput) => Promise<void>
type Options = { canSend(): boolean; revision?(): string }
const STORAGE_KEY = 'tm-connectivity-diagnostics-v1'
const MAX_EVENTS = 100
const TTL_MS = 24 * 60 * 60 * 1000
const SEND_INTERVAL_MS = 30_000
const MAX_BYTES = 2048
const kinds = ['ws.attempt', 'ws.open', 'ws.close', 'visibility', 'network', 'http.done', 'http.error'] as const
const routes = ['workspace', 'unread', 'notifications', 'attention', 'chat', 'other'] as const
const reasons = ['transport', 'hidden', 'timeout', 'auth', 'retry', 'stable', 'abort', 'online', 'offline', 'error'] as const
const idPattern = /^[a-zA-Z0-9_-]{1,64}$/
let events: ConnectivityEvent[] = []
let dropped = 0
let runId = ''
let loaded = false
let generation = 0
let lastSentAt = -Infinity
let inflight: Promise<void> | undefined
let connection: { sender: Sender; options: Options; revision?: string; blocked: boolean } | undefined
let troubled = false
const restoredEvents = new Set<ConnectivityEvent>()
let boundToActor = false

function newRunId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`
}

/** Copy only structural metadata, including when reading storage written by an older page. */
function sanitize(kind: ConnectivityEvent['kind'], fields: Fields, at: number): ConnectivityEvent {
  const event: ConnectivityEvent = { kind, at }
  if (typeof fields.requestId === 'string' && idPattern.test(fields.requestId)) event.requestId = fields.requestId
  if (routes.includes(fields.route!)) event.route = fields.route
  if (reasons.includes(fields.reason!)) event.reason = fields.reason
  if (fields.source === 'network' || fields.source === 'cache') event.source = fields.source
  if (typeof fields.visible === 'boolean') event.visible = fields.visible
  for (const [key, min, max, integer] of [
    ['durationMs', 0, 86_400_000, false], ['delayMs', 0, 86_400_000, false],
    ['status', 100, 599, true], ['code', 0, 4999, true], ['inflight', 0, 1000, true],
  ] as const) {
    const value = fields[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value))) event[key] = value
  }
  return event
}

function prune(): void {
  const now = Date.now()
  const current = events.filter(event => event.at <= now && event.at > now - TTL_MS)
  dropped = Math.min(1_000_000, dropped + events.length - current.length + Math.max(0, current.length - MAX_EVENTS))
  events = current.slice(-MAX_EVENTS)
}

function persist(): void {
  try { globalThis.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify({ runId, events, dropped })) } catch { /* Storage is optional. */ }
}

function load(): void {
  if (loaded) return
  loaded = true
  runId = newRunId()
  try {
    const raw = globalThis.sessionStorage?.getItem(STORAGE_KEY)
    // Bound work before parsing; every accepted event is sanitized again below.
    if (raw && raw.length <= 64_000) {
      const saved: unknown = JSON.parse(raw)
      if (saved && typeof saved === 'object' && 'events' in saved && Array.isArray(saved.events)) {
        if ('dropped' in saved && typeof saved.dropped === 'number' && Number.isInteger(saved.dropped) && saved.dropped >= 0) dropped = Math.min(1_000_000, saved.dropped)
        for (const value of saved.events.slice(-MAX_EVENTS)) {
          if (value && typeof value === 'object' && kinds.includes(value.kind) && Number.isSafeInteger(value.at) && value.at >= 0) {
            const event = sanitize(value.kind, value, value.at)
            events.push(event)
            restoredEvents.add(event)
          }
        }
      }
    }
  } catch { /* Corrupt or disabled storage must not affect application requests. */ }
  prune()
  persist()
}

function checkRevision(): void {
  if (!connection?.options.revision) return
  const revision = connection.options.revision()
  if (revision === connection.revision) return
  clearConnectivityDiagnostics()
  connection.revision = revision
}

export function connectivityRunId(): string {
  load()
  checkRevision()
  return runId
}

/** Recording never sends an error immediately, and accepts no text, URL or business data. */
export function recordConnectivity(kind: ConnectivityEvent['kind'], fields: Fields = {}): void {
  if (!kinds.includes(kind)) return
  load()
  checkRevision()
  prune()
  if (events.length === MAX_EVENTS) { events.shift(); dropped = Math.min(1_000_000, dropped + 1) }
  events.push(sanitize(kind, fields, Date.now()))
  persist()
  const recovered = troubled && (kind === 'ws.open' || kind === 'http.done' && fields.source === 'network')
  if (kind === 'http.error' || kind === 'ws.close' && fields.reason !== 'hidden' && fields.reason !== 'auth' || kind === 'network' && fields.reason === 'offline') troubled = true
  if (recovered) {
    troubled = false
    queueMicrotask(() => { void flushConnectivityDiagnostics() })
  }
}

export function clearConnectivityDiagnostics(): void {
  loaded = true
  events = []
  dropped = 0
  troubled = false
  restoredEvents.clear()
  runId = newRunId()
  generation++
  if (connection) connection.blocked = false
  try { globalThis.sessionStorage?.removeItem(STORAGE_KEY) } catch { /* Storage is optional. */ }
}

function active(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && (typeof navigator === 'undefined' || navigator.onLine !== false)
}

/** Best effort, one bounded packet. No retry timer, no session acquisition and no self-diagnostics. */
export async function flushConnectivityDiagnostics(): Promise<void> {
  load()
  checkRevision()
  const current = connection
  if (!current || current.blocked || inflight || !active() || !current.options.canSend() || Date.now() - lastSentAt < SEND_INTERVAL_MS) return
  prune()
  persist()
  if (!events.length) return
  // Include the recovery that triggered delivery even after a long outage filled the ring.
  const batch = events.slice(-12)
  const payload: ConnectivityDiagnosticsInput = { source: 'page', event: 'connectivity', details: { runId, events: batch, ...(dropped ? { dropped } : {}) } }
  const encoder = new TextEncoder()
  while (batch.length && encoder.encode(JSON.stringify(payload)).byteLength > MAX_BYTES) batch.shift()
  if (!batch.length) return
  const sentGeneration = generation
  const sentDropped = dropped
  lastSentAt = Date.now()
  let delivered = false
  const pending = Promise.resolve().then(async () => {
    checkRevision()
    if (generation === sentGeneration && connection === current && active() && current.options.canSend()) {
      await current.sender(payload)
      delivered = true
    }
  })
  inflight = pending
  try {
    await pending
    checkRevision()
    if (delivered && generation === sentGeneration) {
      // New records may have displaced sent records while the request was in flight.
      const sent = new Set(batch)
      events = events.filter(event => !sent.has(event))
      dropped = Math.max(0, dropped - sentDropped)
      persist()
    }
  } catch (error: unknown) {
    if (generation === sentGeneration && error && typeof error === 'object' && 'status' in error && (error.status === 401 || error.status === 429)) current.blocked = true
    // Keep the ring for the next external recovery/visibility signal; never record our own failure.
  } finally { if (inflight === pending) inflight = undefined }
}

export function startConnectivityDiagnostics(sender: Sender, options: Options): () => void {
  load()
  if (!boundToActor) {
    // A reload may have missed another tab's account switch. Without storing auth-derived
    // ownership, only events recorded by this page can be attributed to its first confirmed actor.
    events = events.filter(event => !restoredEvents.has(event))
    restoredEvents.clear()
    dropped = 0
    boundToActor = true
    persist()
  }
  const previousRevision = connection?.revision
  const current = { sender, options, revision: options.revision?.(), blocked: false }
  connection = current
  if (previousRevision !== undefined && previousRevision !== current.revision) clearConnectivityDiagnostics()
  const onVisibility = () => {
    recordConnectivity('visibility', { visible: document.visibilityState === 'visible' })
    if (document.visibilityState === 'visible') void flushConnectivityDiagnostics()
  }
  const onNetwork = () => {
    recordConnectivity('network', { reason: navigator.onLine === false ? 'offline' : 'online' })
    if (navigator.onLine !== false) void flushConnectivityDiagnostics()
  }
  const onFocus = () => { void flushConnectivityDiagnostics() }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onNetwork)
    window.addEventListener('offline', onNetwork)
    window.addEventListener('focus', onFocus)
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
  void flushConnectivityDiagnostics()
  return () => {
    if (connection === current) connection = undefined
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onNetwork)
      window.removeEventListener('offline', onNetwork)
      window.removeEventListener('focus', onFocus)
    }
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
  }
}
