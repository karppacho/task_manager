import { LIVE_PROTOCOL, type Actor, type WsEvent } from '@task-manager/shared/model'
import type { WebSocket } from 'ws'
import type { SocketObservation, WsCloseReason } from '../../http/observability'

export interface LiveClient extends Actor {
  /** The session the socket was opened with: «Выйти» closes the channels of that session (closeSessions). */
  sessionId?: string
  /**
   * What the socket was opened to speak: LIVE_PROTOCOL for /api/ws?v=2. Without it the socket is an app from before «Долг» 16
   * and gets the events it knows (forOldApp).
   */
  protocol?: number
  /**
   * Checked on every heartbeat: the person as they are now (role, administrator, rights), or null when the session ended
   * or the user was disabled — then the socket closes. So rights changed meanwhile reach what the socket is sent within
   * a heartbeat, or at once through refresh().
   */
  resolve?: () => Promise<Actor | null>
  observation?: SocketObservation
  checkError?: () => void
}

/** The client takes the person's current role and rights; what was sent before stays sent. */
function apply(client: LiveClient, fresh: Actor): void {
  client.role = fresh.role
  client.isAdmin = fresh.isAdmin
  client.rights = fresh.rights
  client.taskVisibilityScope = fresh.taskVisibilityScope
}

interface Entry {
  client: LiveClient
  alive: boolean
  /**
   * Counts the refreshes of this socket's person. What a heartbeat read is applied only if the number is the one it started
   * with: a refresh that came in meanwhile read after a change that the heartbeat may not have seen, and its answer is newer.
   */
  epoch: number
  checking: boolean
}

const HEARTBEAT_MS = 30_000
/** Close code for a socket whose session is gone; the client may stop reconnecting. */
export const SESSION_ENDED_CODE = 4401
/** A temporary server/DB failure does not revoke the browser's credentials. */
export const TEMPORARY_FAILURE_CODE = 1011
/**
 * A socket with more than this unsent (ws `bufferedAmount`) is not keeping up: a phone in a tunnel, a tab asleep. An event is a
 * kilobyte or two, so this is hundreds of them. It is cut off rather than fed (see send); the app reconnects and loads the list again.
 */
export const BUFFER_LIMIT_BYTES = 1024 * 1024

/**
 * An event as an app from before «Долг» 16 knows it: that app reloads the list on `task.changed` and `directory.changed`, and on
 * nothing it has never heard of. So a task that is gone from the viewer is a `task.changed` (as it was before), and a command to load
 * the list again is the `directory.changed` of old.
 */
export function forOldApp(event: WsEvent): WsEvent {
  switch (event.type) {
    case 'task.changed':
    case 'task.removed':
      return { type: 'task.changed', taskId: event.taskId }
    case 'tasks.resync':
    case 'data.changed':
      return { type: 'directory.changed' }
    default:
      return event
  }
}

/** The frame of one event for each protocol, made when first asked for: one stringify per protocol, however many sockets get it. */
function framesOf(event: WsEvent): (protocol: number) => string {
  let current: string | undefined
  let old: string | undefined
  return (protocol) => (protocol >= LIVE_PROTOCOL ? (current ??= JSON.stringify(event)) : (old ??= JSON.stringify(forOldApp(event))))
}

/**
 * In-process registry of open /api/ws sockets, keyed by user. A single server process holds every
 * connection, so publishing is a direct send (several processes would need a broker in between).
 *
 * API for other modules:
 *   liveHub.publish(userIds, event)  sends a WsEvent to every open tab of these users
 *   liveHub.broadcast(event)         sends it to everyone connected
 *   liveHub.connected()              who is online (id, role, rights), to filter by visibility before publishing
 *   liveHub.refresh(ids, load)       re-reads people whose rights, department or account changed (refreshLive in service.ts)
 *   liveHub.closeSessions(ids)       closes the channels opened with these sessions (after «Выйти»)
 * Events are written in the newest protocol; a socket that opened without ?v=2 gets each in the form it knows (forOldApp).
 * Visibility-aware wrappers live in ./service.ts: publishToChat(db, chatKey, event) and
 * publishTaskChanged(db, taskId, before) for the events about a task (task.changed, task.removed, tasks.resync).
 */
export class LiveHub {
  private readonly entries = new Map<WebSocket, Entry>()
  private readonly byUser = new Map<string, Set<WebSocket>>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly heartbeatMs = HEARTBEAT_MS,
    private readonly bufferLimit = BUFFER_LIMIT_BYTES,
  ) {}

  add(socket: WebSocket, client: LiveClient): void {
    this.entries.set(socket, { client, alive: true, epoch: 0, checking: false })
    const sockets = this.byUser.get(client.id) ?? new Set()
    sockets.add(socket)
    this.byUser.set(client.id, sockets)

    socket.on('pong', () => {
      const entry = this.entries.get(socket)
      if (entry) entry.alive = true
    })
    socket.on('close', (code: number) => {
      client.observation?.close(code)
      this.remove(socket)
    })
    socket.on('error', () => this.terminate(socket, 'transport'))
    this.startHeartbeat()
  }

  publish(userIds: Iterable<string>, event: WsEvent): void {
    const frame = framesOf(event)
    for (const userId of new Set(userIds)) {
      for (const socket of this.byUser.get(userId) ?? []) this.send(socket, frame)
    }
  }

  broadcast(event: WsEvent): void {
    const frame = framesOf(event)
    for (const socket of this.entries.keys()) this.send(socket, frame)
  }

  /** Connected users, one entry per user, with the rights they had at the last check. */
  connected(): Actor[] {
    const users = new Map<string, Actor>()
    for (const { client } of this.entries.values()) {
      users.set(client.id, {
        id: client.id, role: client.role, isAdmin: client.isAdmin, rights: client.rights,
        ...(client.taskVisibilityScope ? { taskVisibilityScope: client.taskVisibilityScope } : {}),
      })
    }
    return [...users.values()]
  }

  /**
   * Re-reads these people now (after a change of their rights, department or account): `load` returns the active ones as
   * they are; anyone missing from its answer is disconnected.
   *
   * Their sockets are numbered (epoch) before the read, so a heartbeat that started earlier — or an earlier refresh that ends
   * later — cannot lay older rights over these. When the read fails the rights cannot be told: the sockets close with a
   * temporary failure (credentials stay valid; reconnect rechecks rights), and the error goes on to the
   * caller, who has nothing to undo — the change itself is already committed.
   */
  async refresh(ids: Iterable<string>, load: (ids: string[]) => Promise<Map<string, Actor>>): Promise<void> {
    const online = [...new Set(ids)].filter((id) => this.byUser.has(id))
    if (online.length === 0) return
    const numbered = new Map<WebSocket, number>()
    for (const id of online) {
      for (const socket of this.byUser.get(id) ?? []) {
        const entry = this.entries.get(socket)
        if (entry) numbered.set(socket, ++entry.epoch)
      }
    }
    let fresh: Map<string, Actor>
    try {
      fresh = await load(online)
    } catch (error) {
      for (const [socket, epoch] of numbered) {
        if (this.entries.get(socket)?.epoch === epoch) this.closeSocket(socket, TEMPORARY_FAILURE_CODE, 'rights-check-error')
      }
      throw error
    }
    for (const [socket, epoch] of numbered) {
      const entry = this.entries.get(socket)
      // Gone, or a newer refresh has taken it over.
      if (!entry || entry.epoch !== epoch) continue
      const actor = fresh.get(entry.client.id)
      if (actor) apply(entry.client, actor)
      else this.closeSocket(socket, SESSION_ENDED_CODE, 'session-ended')
    }
  }

  /** Closes the channels opened with these sessions (after «Выйти»): a tab that signed out must not go on listening. */
  closeSessions(sessionIds: Iterable<string>): void {
    const ended = new Set(sessionIds)
    for (const [socket, entry] of this.entries) {
      if (entry.client.sessionId !== undefined && ended.has(entry.client.sessionId)) this.closeSocket(socket, SESSION_ENDED_CODE, 'session-ended')
    }
  }

  get size(): number {
    return this.entries.size
  }

  /**
   * One frame to one socket, in the protocol it speaks. Sockets still connecting or already closing are skipped. A socket that
   * is behind (more than the limit unsent) is cut off, and the event is not queued behind that: a peer that cannot keep up would
   * only grow the buffer here. `terminate`, not `close`: the closing handshake would wait in the same queue. The app reconnects, and a
   * reconnection loads the list again, so what it missed is not lost.
   */
  private send(socket: WebSocket, frame: (protocol: number) => string): void {
    // 1 = OPEN.
    if (socket.readyState !== 1) return
    if (socket.bufferedAmount > this.bufferLimit) return this.terminate(socket, 'buffer-limit')
    const text = frame(this.entries.get(socket)?.client.protocol ?? 1)
    this.entries.get(socket)?.client.observation?.sent(Buffer.byteLength(text))
    socket.send(text)
  }

  private closeSocket(socket: WebSocket, code: number, reason: WsCloseReason): void {
    this.entries.get(socket)?.client.observation?.reason(reason)
    socket.close(code, code === SESSION_ENDED_CODE ? 'session ended' : 'temporary failure')
  }

  private terminate(socket: WebSocket, reason: WsCloseReason): void {
    this.entries.get(socket)?.client.observation?.reason(reason)
    socket.terminate()
  }

  private remove(socket: WebSocket): void {
    const entry = this.entries.get(socket)
    if (!entry) return
    this.entries.delete(socket)
    const sockets = this.byUser.get(entry.client.id)
    sockets?.delete(socket)
    if (sockets?.size === 0) this.byUser.delete(entry.client.id)
    if (this.entries.size === 0) this.stopHeartbeat()
  }

  private startHeartbeat(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.beat(), this.heartbeatMs)
    this.timer.unref()
  }

  private stopHeartbeat(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Drops sockets that missed the last ping, pings the rest and re-reads their sessions and rights. */
  private async beat(): Promise<void> {
    const checks: Promise<void>[] = []
    for (const [socket, entry] of this.entries) {
      if (socket.readyState !== 1) continue
      if (!entry.alive) {
        this.terminate(socket, 'heartbeat-timeout')
        continue
      }
      entry.alive = false
      socket.ping()
      const { resolve } = entry.client
      if (resolve && !entry.checking) {
        entry.checking = true
        const epoch = entry.epoch
        checks.push(
          Promise.resolve().then(resolve).then(
            (fresh) => {
              // A refresh came in while this was being read: it read after a change this may have read before, so its answer stands.
              if (entry.epoch !== epoch) return
              if (fresh) apply(entry.client, fresh)
              else this.closeSocket(socket, SESSION_ENDED_CODE, 'session-ended')
            },
            () => {
              entry.client.checkError?.()
              if (entry.epoch === epoch) this.closeSocket(socket, TEMPORARY_FAILURE_CODE, 'rights-check-error')
            },
          ).finally(() => { entry.checking = false }),
        )
      }
    }
    await Promise.all(checks)
  }
}

export const liveHub = new LiveHub()
