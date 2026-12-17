import { useEffect, useRef, useState } from 'react'
import { endSession, isCurrentSession, onSessionEnded, sessionEnded, sessionEpoch, sessionRevision } from '../pwa/session'
import { authPaused, onAuthPauseChange } from '../pwa/authPause'
import { LIVE_PROTOCOL, type WsEvent } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { invalidateContent, taskWasRemoved } from '../personalData'
import { probeSession } from '../pwa/sessionTransport'
import { confirmsSessionStart, SESSION_STALE_HEADER } from '../pwa/shared'
import { AUTH_RECOVERY_HEADER, hasCookieLocks, isAuthFailure } from '../pwa/cookieExchange'
import { connectivityRunId, recordConnectivity } from '../pwa/connectivityDiagnostics'

type Listener = (event: WsEvent) => void
type StatusListener = (connected: boolean, reconnected: boolean) => void

const BACKOFF_MIN_MS = 1000
const BACKOFF_MAX_MS = 30_000
// Lets a component remount (StrictMode, route change) without dropping the socket.
const IDLE_CLOSE_MS = 3000
const CONNECT_TIMEOUT_MS = 15_000
const STABLE_MS = 30_000
const FLAP_WINDOW_MS = 60_000
const COOLDOWN_MS = 60_000

/**
 * One WebSocket to /api/ws for the whole tab, opened while anyone listens. Reconnects with
 * exponential backoff. Browser wake events respect the same retry budget.
 * Events missed while offline are not replayed: listeners refetch on `reconnected`.
 */
export class LiveConnection {
  private socket: WebSocket | null = null
  private opening: AbortController | null = null
  private readonly listeners = new Set<Listener>()
  private readonly statusListeners = new Set<StatusListener>()
  private retryTimer: number | undefined
  private idleTimer: number | undefined
  private connectTimer: number | undefined
  private stableTimer: number | undefined
  private nextAttemptAt = 0
  private cooldownUntil = 0
  private shortConnections: number[] = []
  private openedAt: number | undefined
  private attempt = 0
  private everOpened = false
  /** A socket failed before any opened: the app started offline and showed cached data. */
  private failedBeforeOpen = false
  connected = false

  constructor() {
    onSessionEnded(() => this.stop())
    onAuthPauseChange(() => { if (authPaused(sessionEpoch())) this.stop(); else this.retryNow() })
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => this.retryNow())
      window.addEventListener('offline', () => this.suspend())
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.retryNow()
        else this.suspend()
      })
    }
  }

  /** A known revocation closes immediately, including pending retries and idle timers. */
  stop(): void {
    this.suspend()
    this.everOpened = false
    this.failedBeforeOpen = false
    this.attempt = 0
    this.nextAttemptAt = 0
    this.cooldownUntil = 0
    this.shortConnections = []
  }

  /** A background/offline pause keeps the reconnect history and never starts new work. */
  private suspend(): void {
    this.opening?.abort()
    this.opening = null
    globalThis.clearTimeout(this.retryTimer)
    globalThis.clearTimeout(this.idleTimer)
    globalThis.clearTimeout(this.connectTimer)
    globalThis.clearTimeout(this.stableTimer)
    this.retryTimer = undefined
    this.idleTimer = undefined
    const socket = this.socket
    this.socket = null
    if (socket) {
      const durationMs = this.openedAt === undefined ? 0 : Date.now() - this.openedAt
      this.noteShortConnection()
      // A succession of hide/show or offline/online events shares the ordinary retry budget.
      if (!this.available()) this.scheduleRetry()
      recordConnectivity('ws.close', { durationMs, delayMs: Math.max(0, this.nextAttemptAt - Date.now()), reason: document.visibilityState === 'visible' ? 'abort' : 'hidden', visible: document.visibilityState === 'visible' })
    }
    socket?.close()
    this.setConnected(false, false)
  }

  private available(): boolean {
    return document.visibilityState === 'visible' && navigator.onLine !== false
  }

  private noteShortConnection(): void {
    if (this.openedAt === undefined) return
    const now = Date.now(), durationMs = now - this.openedAt
    this.openedAt = undefined
    if (durationMs >= STABLE_MS) return
    this.shortConnections = this.shortConnections.filter(at => now - at < FLAP_WINDOW_MS)
    this.shortConnections.push(now)
    if (this.shortConnections.length >= 5) this.cooldownUntil = now + COOLDOWN_MS
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    this.wake()
    return () => {
      this.listeners.delete(listener)
      this.sleepIfIdle()
    }
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  private wake(): void {
    window.clearTimeout(this.idleTimer)
    this.retryNow()
  }

  private sleepIfIdle(): void {
    if (this.listeners.size > 0) return
    window.clearTimeout(this.idleTimer)
    this.idleTimer = window.setTimeout(() => {
      if (this.listeners.size > 0) return
      window.clearTimeout(this.retryTimer)
      this.retryTimer = undefined
      const socket = this.socket
      this.socket = null
      this.opening?.abort()
      globalThis.clearTimeout(this.connectTimer)
      globalThis.clearTimeout(this.stableTimer)
      socket?.close()
      this.setConnected(false, false)
    }, IDLE_CLOSE_MS)
  }

  private async open(): Promise<void> {
    if (this.opening || this.socket || !this.available() || DEMO || typeof WebSocket === 'undefined' || sessionEnded() || authPaused(sessionEpoch())) return
    const revision = sessionRevision()
    const epoch = sessionEpoch()
    const opening = new AbortController()
    this.opening = opening
    try {
      const response = await probeSession(epoch, opening.signal)
      if (opening.signal.aborted || !this.available() || !isCurrentSession(revision) || this.listeners.size === 0) return
      if (response.status === 401) {
        if (!response.headers.has(SESSION_STALE_HEADER) && await isAuthFailure(response) && isCurrentSession(revision)) endSession(true, true, epoch)
        return
      }
      // A browser without the shared mutex needs an explicit later wake, not an endless refresh loop.
      if (response.headers.get(AUTH_RECOVERY_HEADER) === 'unavailable' && !hasCookieLocks()) return
      if (!await confirmsSessionStart(response)) throw new TypeError('Не удалось проверить вход перед подключением.')
      if (opening.signal.aborted || !this.available() || !isCurrentSession(revision) || this.listeners.size === 0) return
      // ?v=: the events of this protocol, the tasks themselves in them; without it a server sends what an older app knows.
      const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws?v=${LIVE_PROTOCOL}&runId=${encodeURIComponent(connectivityRunId())}`
      recordConnectivity('ws.attempt', { visible: true })
      const socket = new WebSocket(url)
      this.socket = socket
      this.openedAt = undefined
      let openedAt: number | undefined
      let timedOut = false
      const closed = (code: number) => {
        if (this.socket !== socket) return
        globalThis.clearTimeout(this.connectTimer)
        globalThis.clearTimeout(this.stableTimer)
        if (!isCurrentSession(revision)) { this.stop(); return }
        this.socket = null
        const durationMs = openedAt === undefined ? 0 : Date.now() - openedAt
        if (!this.everOpened) this.failedBeforeOpen = true
        this.noteShortConnection()
        this.setConnected(false, false)
        if (this.listeners.size > 0) this.scheduleRetry()
        recordConnectivity('ws.close', { code, durationMs, delayMs: Math.max(0, this.nextAttemptAt - Date.now()), reason: timedOut ? 'timeout' : code === 4401 ? 'auth' : 'transport', visible: this.available() })
      }
      this.connectTimer = window.setTimeout(() => {
        if (this.socket !== socket || openedAt !== undefined) return
        timedOut = true
        closed(1006)
        socket.close()
      }, CONNECT_TIMEOUT_MS)
      socket.onopen = () => {
        if (this.socket !== socket || !isCurrentSession(revision)) return
        if (!this.available()) { this.suspend(); return }
        globalThis.clearTimeout(this.connectTimer)
        openedAt = Date.now()
        this.openedAt = openedAt
        recordConnectivity('ws.open', { visible: true })
        // Started offline counts too: what is on screen came from the cache and must be refetched.
        const reconnected = this.everOpened || this.failedBeforeOpen
        if (reconnected) invalidateContent()
        this.everOpened = true
        this.stableTimer = window.setTimeout(() => {
          if (this.socket !== socket || !this.connected || !this.available()) return
          this.attempt = 0
          this.nextAttemptAt = 0
          this.cooldownUntil = 0
          this.shortConnections = []
        }, STABLE_MS)
        this.setConnected(true, reconnected)
      }
      socket.onmessage = (message) => {
        if (this.socket !== socket || !this.available() || !isCurrentSession(revision)) return
        let event: WsEvent
        try {
          event = JSON.parse(String(message.data)) as WsEvent
        } catch {
          return
        }
        if (event.type === 'task.removed') invalidateContent([event.taskId], event.permanent === true)
        else if (event.type === 'data.changed') invalidateContent()
        else if (event.type === 'task.changed' && taskWasRemoved(event.taskId)) return
        else if ('message' in event && event.message.taskId && taskWasRemoved(event.message.taskId)) return
        for (const listener of [...this.listeners]) listener(event)
      }
      socket.onclose = event => closed(event.code)
    } catch {
      // Offline, a proxy page or a refused refresh never erases an accepted offline identity.
      if (!opening.signal.aborted && isCurrentSession(revision) && this.listeners.size > 0) {
        this.failedBeforeOpen = true
        this.scheduleRetry()
      }
    } finally {
      if (this.opening === opening) {
        this.opening = null
        if (!opening.signal.aborted && this.nextAttemptAt > Date.now()) this.retryNow()
      }
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== undefined || sessionEnded() || authPaused(sessionEpoch())) return
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.attempt)
    this.attempt += 1
    this.nextAttemptAt = Math.max(this.nextAttemptAt, Date.now() + base / 2 + Math.random() * (base / 2), this.cooldownUntil)
    this.retryNow()
  }

  /** Wakes once without bypassing backoff or the flapping cooldown. */
  retryNow(): void {
    if (!this.available() || this.socket || this.opening || this.listeners.size === 0 || sessionEnded() || authPaused(sessionEpoch())) return
    const delay = Math.max(this.nextAttemptAt, this.cooldownUntil) - Date.now()
    if (delay > 0) {
      if (this.retryTimer === undefined) this.retryTimer = window.setTimeout(() => { this.retryTimer = undefined; this.retryNow() }, delay)
      return
    }
    window.clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    void this.open()
  }

  private setConnected(connected: boolean, reconnected: boolean): void {
    if (this.connected === connected) return
    this.connected = connected
    for (const listener of [...this.statusListeners]) listener(connected, reconnected)
  }
}

const live = new LiveConnection()

/** Subscribes outside React; returns the unsubscribe function. */
export function subscribeLive(listener: Listener): () => void {
  return live.subscribe(listener)
}

export interface LiveOptions {
  /** Called after the socket comes back from a drop: refetch what may have been missed. */
  onReconnect?: () => void
}

/**
 * Live server events for a component. `onEvent` may change every render; the latest one is used.
 * Returns whether the live channel is connected right now.
 */
export function useLive(onEvent: Listener, options: LiveOptions = {}): boolean {
  const handler = useRef(onEvent)
  const reconnect = useRef(options.onReconnect)
  handler.current = onEvent
  reconnect.current = options.onReconnect
  const [connected, setConnected] = useState(live.connected)

  useEffect(() => {
    const unsubscribe = live.subscribe((event) => handler.current(event))
    const unwatch = live.onStatus((isConnected, reconnected) => {
      setConnected(isConnected)
      if (reconnected) reconnect.current?.()
    })
    setConnected(live.connected)
    return () => {
      unwatch()
      unsubscribe()
    }
  }, [])

  return connected
}
