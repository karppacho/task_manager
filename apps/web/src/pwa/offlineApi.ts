import {
  API_CACHE, CACHED_AT_HEADER, confirmsSessionStart, isOfflineCacheable, isProtectedApi, isSessionState,
  newSessionEpoch, AUTH_PAUSE_HEADER, SESSION_EPOCH_HEADER, SESSION_START, SESSION_STALE_HEADER, WORKSPACE_PATH, type AuthAdmission, type SessionState,
} from './shared'
import type { WebRefreshResponse } from '@task-manager/shared/model'
import { ReadGate, retryAfterMs } from './readGate'
import { AUTH_CHECK_PATH, COOKIE_EXCHANGE_LOCK, CREDENTIAL_REVISION_HEADER, SESSION_JOURNAL_LOCK, availableOriginLock, canRepeatAfter401, completeExchange, confirmsUnchangedCookies, hasCookieLocks, hasReplayableBody, isAuthFailure, originLock, recoveryResponse, recoveryUnavailable } from './cookieExchange'

export const SESSION_CACHE = 'tm-api-session'
const STATE_PATH = '/api/.session-state'
const LEGACY_ENDED_PATH = '/api/.session-ended'
export const SNAPSHOT_TIMEOUT_MS = 4000
export const AUTH_TIMEOUT_MS = 8000
export const AUTH_EFFECT_ACK_TIMEOUT_MS = 20_000

/** A worker-owned, persisted epoch binds messages, cached responses and session-changing network exchanges. */
export class OfflineApi {
  private state!: SessionState
  private mutations: Promise<unknown> = Promise.resolve()
  private exchanges: Promise<unknown> = Promise.resolve()
  private authPending = 0
  private readonly admissions = new Map<string, { epoch: string; timer: ReturnType<typeof setTimeout> }>()
  private readonly effectAcks = new Map<string, { epoch: string; acknowledge(): void; completed: Promise<unknown> }>()
  private readonly ready: Promise<void>
  private refreshing: Promise<Response> | undefined
  private readonly owner = newSessionEpoch()
  private readonly snapshotReads = new ReadGate()
  private readonly networkReads = new ReadGate()

  constructor(
    private readonly storage: CacheStorage,
    private readonly fetcher: typeof fetch,
    private readonly revoked: (target: string, state: SessionState) => Promise<void>,
    private readonly updated: () => Promise<void>,
    private readonly finished: (id: string, epoch: string, state: SessionState) => Promise<void> = async () => {},
    initial?: SessionState,
  ) {
    const initialize = async () => {
      const cache = await this.storage.open(SESSION_CACHE)
      const saved = await cache.match(STATE_PATH)
      const value: unknown = saved ? await saved.json().catch(() => null) : null
      this.state = isSessionState(value) ? value : initial && isSessionState(initial) ? initial : {
        epoch: newSessionEpoch(), ended: Boolean(await cache.match(LEGACY_ENDED_PATH)), expired: true, bootstrap: true,
      }
      const expectedEpoch = this.state.epoch
      const entries = this.entries(this.state)
      const { authIds: _ids, authStarted: _started, protocol: _protocol, ...canonical } = this.state
      this.state = { ...canonical, authEntries: entries }
      if (hasCookieLocks()) await this.persist(this.state, expectedEpoch, (durable) => {
        for (const [id, entry] of Object.entries(durable)) {
          if (entry.phase === 'dispatched') durable[id] = { ...entry, phase: 'in-doubt' }
          else if (entry.phase === 'prepared' && entry.expiresAt <= Date.now()) delete durable[id]
        }
      })
    }
    // A first-install native exchange and an activating worker share both the journal and the cookie mutex.
    this.ready = hasCookieLocks() ? originLock(COOKIE_EXCHANGE_LOCK, initialize) : initialize()
  }

  private entries(state: SessionState): Record<string, AuthAdmission> {
    if (state.authEntries) return { ...state.authEntries }
    // Compatibility with the previous persisted journal; a new cookie owner reconciles these under the origin mutex.
    return Object.fromEntries([...new Set([...(state.authIds ?? []), ...(state.authStarted ?? [])])].map((id) => [id, {
      owner: 'legacy', epoch: state.epoch, phase: state.authStarted?.includes(id) ? 'dispatched' : 'prepared', expiresAt: 0,
    }]))
  }

  private async persist(state: SessionState, expectedEpoch = this.state.epoch, changeEntries?: (entries: Record<string, AuthAdmission>) => void, commitGuard?: () => boolean): Promise<boolean> {
    return originLock(SESSION_JOURNAL_LOCK, async () => {
      const cache = await this.storage.open(SESSION_CACHE)
      const saved = await cache.match(STATE_PATH)
      const value: unknown = saved ? await saved.json().catch(() => null) : null
      if (isSessionState(value) && value.epoch !== expectedEpoch) {
        this.state = value
        return false
      }
      const entries = this.entries(isSessionState(value) ? value : state)
      changeEntries?.(entries)
      if (state.epoch !== expectedEpoch) {
        for (const [id, entry] of Object.entries(entries)) if (entry.phase !== 'dispatched' && entry.epoch !== state.epoch) delete entries[id]
      }
      if (state.epoch !== expectedEpoch && !commitGuard) await this.storage.delete(API_CACHE)
      if (isSessionState(value) && value.epoch === state.epoch) state = {
        ...state,
        userId: state.userId ?? value.userId,
        sessionId: state.sessionId ?? value.sessionId,
        credentialRevision: state.credentialRevision === undefined && value.credentialRevision === undefined ? undefined : Math.max(state.credentialRevision ?? 0, value.credentialRevision ?? 0),
        contentRevision: state.contentRevision === undefined && value.contentRevision === undefined ? undefined : Math.max(state.contentRevision ?? 0, value.contentRevision ?? 0),
      }
      const barriers = {
        authEntries: entries, authIds: Object.keys(entries),
        authStarted: Object.entries(entries).filter(([, entry]) => entry.phase !== 'prepared').map(([id]) => id),
      }
      const write = () => cache.put(STATE_PATH, new Response(JSON.stringify({ ...state, ...barriers })))
      if (commitGuard) {
        // The candidate epoch stays behind a dispatched barrier until this commit point. A failed/aborted
        // journal publication can restore A without having destroyed its snapshots.
        const restore = async () => {
          if (isSessionState(value)) await cache.put(STATE_PATH, new Response(JSON.stringify(value)))
          else await cache.delete(STATE_PATH)
        }
        try { await write() } catch (error) { await restore(); throw error }
        if (!commitGuard()) { await restore(); return false }
        // Cancellation after this point cannot roll a confirmed B back to A after A's cache is removed.
        if (state.epoch !== expectedEpoch) await this.storage.delete(API_CACHE)
      } else await write()
      if (this.state.epoch === state.epoch) Object.assign(this.state, barriers)
      return true
    })
  }

  private async reload(): Promise<void> {
    await this.mutations
    const saved = await (await this.storage.open(SESSION_CACHE)).match(STATE_PATH)
    const value: unknown = saved ? await saved.json().catch(() => null) : null
    if (isSessionState(value)) {
      const { protocol: _protocol, ...state } = value
      this.state = state
    }
  }

  private mutate<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.mutations.then(work)
    this.mutations = pending.catch(() => undefined)
    return pending
  }

  async current(): Promise<SessionState> {
    await this.ready
    await this.reload()
    await this.reconcileOrphans()
    const { authEntries: _entries, authStarted: _started, authIds: _ids, protocol: _protocol, ...canonical } = this.state
    return { ...canonical, authIds: Object.keys(this.entries(this.state)), protocol: 2, ownPasswordEffectProtocol: 1 }
  }

  private barrier(): boolean { return Object.keys(this.entries(this.state)).length > 0 }

  private doubts(): [string, AuthAdmission][] {
    return Object.entries(this.entries(this.state)).filter(([, entry]) => entry.phase === 'in-doubt')
  }

  private async markInDoubt(id: string, epoch: string): Promise<void> {
    await this.mutate(() => this.persist(this.state, this.state.epoch, (entries) => {
      const entry = entries[id]
      if (entry?.owner === this.owner && entry.epoch === epoch && entry.phase !== 'prepared') entries[id] = { ...entry, phase: 'in-doubt' }
    }))
  }

  /** Journal admission and the browser's actual private dispatch share one critical section with cookie dispatch admission. */
  async privateDispatch<T>(epoch: string, dispatch: () => T): Promise<{ started: boolean; stale: boolean; value?: T }> {
    await this.ready
    await this.mutations
    const admitted = async () => {
      const saved = await (await this.storage.open(SESSION_CACHE)).match(STATE_PATH)
      const canonical: unknown = saved ? await saved.json().catch(() => null) : null
      if (!isSessionState(canonical) || canonical.epoch !== epoch || canonical.ended) return { started: false, stale: true }
      if (Object.keys(this.entries(canonical)).length || this.authPending) return { started: false, stale: false }
      const value = dispatch()
      // The mutex guards dispatch, not a potentially stalled response. The response is guarded again after its full body.
      void Promise.resolve(value).catch(() => undefined)
      return { started: true, stale: false, value }
    }
    // Without Web Locks every cookie-changing path is refused, so an already accepted unpaused identity may still read.
    return hasCookieLocks() ? originLock(SESSION_JOURNAL_LOCK, admitted) : admitted()
  }

  private async reconcileOrphans(): Promise<void> {
    if (!this.barrier()) return
    await availableOriginLock(COOKIE_EXCHANGE_LOCK, async () => {
      await this.reload()
      const obsolete = Object.entries(this.entries(this.state)).filter(([, entry]) => entry.phase === 'dispatched' || entry.phase === 'prepared' && entry.expiresAt <= Date.now())
      if (!obsolete.length) return
      await this.persist(this.state, this.state.epoch, (entries) => {
        for (const [id, observed] of obsolete) {
          const entry = entries[id]
          if (entry && entry.owner === observed.owner && entry.phase === observed.phase && entry.epoch === observed.epoch) {
            if (entry.phase === 'dispatched') entries[id] = { ...entry, phase: 'in-doubt' }
            else delete entries[id]
          }
        }
      })
    })
  }

  /** Persist the content barrier before acknowledging purge. Older network/cache writes cannot pass it. */
  async invalidateContent(epoch: string): Promise<boolean> {
    await this.ready
    if (epoch !== this.state.epoch || this.state.ended) return false
    this.state = { ...this.state, contentRevision: (this.state.contentRevision ?? 0) + 1 }
    await this.mutate(async () => {
      if (epoch !== this.state.epoch) return
      await (await this.storage.open(API_CACHE)).delete(WORKSPACE_PATH)
      await this.persist(this.state)
    })
    return epoch === this.state.epoch && !this.state.ended
  }

  private contentChanged(): Response {
    return new Response(JSON.stringify({ error: 'conflict', message: 'Данные обновились. Повторите запрос.' }), {
      status: 409, headers: { 'Content-Type': 'application/json' },
    })
  }

  /** One owner record is persisted before its page is allowed to send a cookie-changing request. */
  async admit(id: string, epoch: string): Promise<boolean> {
    await this.ready
    await this.reload()
    if (!id || id.length > 100 || epoch !== this.state.epoch || this.admissions.has(id) || this.entries(this.state)[id]) return false
    const timer = setTimeout(() => {
      void this.release(id) // Fetch has not been admitted yet: no cookie could have changed.
    }, AUTH_TIMEOUT_MS)
    this.admissions.set(id, { epoch, timer })
    let inserted = false
    await this.mutate(() => this.persist(this.state, epoch, (entries) => {
      if (entries[id]) return
      entries[id] = { owner: this.owner, epoch, phase: 'prepared', expiresAt: Date.now() + AUTH_TIMEOUT_MS }
      inserted = true
    }))
    if (inserted && epoch === this.state.epoch) return true
    await this.release(id)
    return false
  }

  private async release(id: string, settled = false): Promise<void> {
    const admission = this.admissions.get(id)
    if (!admission) return
    clearTimeout(admission.timer)
    this.admissions.delete(id)
    await this.mutate(() => this.persist(this.state, this.state.epoch, (entries) => {
      const entry = entries[id]
      // If persisting doubt failed, retaining dispatched is still a durable barrier. Only a proved outcome may remove it.
      if (entry?.owner === this.owner && (entry.phase === 'prepared' ||
        entry.phase === 'dispatched' && settled)) delete entries[id]
    }))
    await this.finished(id, admission.epoch, await this.current())
  }

  private async dispatchAdmission(id: string, epoch: string): Promise<boolean> {
    let admitted = false
    await this.mutate(() => this.persist(this.state, epoch, (entries) => {
      const entry = entries[id]
      // auth() owns a live queued call and has stopped its admission timer. Time spent waiting for another
      // cookie exchange cannot invalidate it; orphan reconciliation still expires abandoned prepared entries.
      if (!entry || entry.owner !== this.owner || entry.epoch !== epoch) return
      entries[id] = { ...entry, phase: 'dispatched' }
      admitted = true
    }))
    return admitted && this.state.epoch === epoch
  }

  /** END rotates the epoch too: an auth exchange begun before revocation cannot revive it. */
  async end(expired = true, expectedEpoch?: string): Promise<boolean> {
    await this.ready
    const target = expectedEpoch ?? this.state.epoch
    if (target !== this.state.epoch) return false
    const next: SessionState = { epoch: newSessionEpoch(), ended: true, expired, previousEpoch: target }
    this.state = next
    const clearing = this.mutate(async () => {
      if (this.state.epoch !== next.epoch) return
      await this.persist(next, target)
    })
    await this.revoked(target, { ...next })
    await clearing
    return true
  }

  /** A candidate identity remains behind a durable barrier until its journal write and final guard succeed. */
  async start(expectedEpoch: string, canCommit: () => boolean = () => true, owner?: string, userId?: string): Promise<SessionState | null> {
    await this.ready
    return this.mutate(async () => {
      if (this.state.epoch !== expectedEpoch || !canCommit()) return null
      const next: SessionState = { epoch: newSessionEpoch(), ended: false, expired: false, ...(owner ? { authOwner: owner } : {}), ...(userId ? { userId } : {}) }
      const transition = owner ?? newSessionEpoch()
      if (!await this.persist(next, expectedEpoch, (entries) => {
        // Technical callers without an auth admission need the same publication barrier as cookie-changing callers.
        if (!owner) entries[transition] = { owner: this.owner, epoch: expectedEpoch, phase: 'dispatched', expiresAt: 0 }
        else {
          const entry = entries[owner]
          if (entry?.owner !== this.owner || entry.epoch !== expectedEpoch || entry.phase !== 'dispatched') throw new TypeError('Missing dispatched session owner')
        }
      }, () => this.state.epoch === expectedEpoch && canCommit())) return null
      this.state = next
      if (!owner) await this.persist(next, next.epoch, (entries) => {
        const entry = entries[transition]
        if (entry?.owner === this.owner && entry.epoch === expectedEpoch && entry.phase === 'dispatched') delete entries[transition]
      })
      const { authEntries: _entries, authStarted: _started, authIds: _ids, protocol: _protocol, ...canonical } = next
      return { ...canonical, authIds: [...this.admissions.keys()], protocol: 2, ownPasswordEffectProtocol: 1 }
    })
  }

  private unauthorized(superseded = false): Response {
    return new Response('{"error":"unauthorized"}', {
      status: 401, headers: { 'Content-Type': 'application/json', [SESSION_EPOCH_HEADER]: this.state.epoch, ...(superseded ? { [SESSION_STALE_HEADER]: '1' } : {}) },
    })
  }

  private stamp(response: Response, epoch: string): Response {
    // Opaque redirects, opaque responses and network errors cannot be reconstructed with status 0.
    if (response.status === 0) return response
    const headers = new Headers(response.headers)
    headers.set(SESSION_EPOCH_HEADER, epoch)
    return new Response([204, 205, 304].includes(response.status) ? null : response.body, { status: response.status, statusText: response.statusText, headers })
  }

  private busy(): Response {
    return new Response('{"error":"internal","message":"Обновляется вход. Повторите запрос."}', {
      status: 503, headers: { 'Content-Type': 'application/json' },
    })
  }

  /** Read the owner of old snapshots before accepting credentials for an existing offline identity. */
  private async offlineOwner(origin: string): Promise<string | undefined> {
    const cache = await this.storage.open(API_CACHE)
    let owner = this.state.userId
    for (const path of ['/api/auth/me', WORKSPACE_PATH]) {
      const cached = await cache.match(new URL(path, origin).href)
      if (!cached) continue
      const value: unknown = await cached.json().catch(() => null)
      const me = value && typeof value === 'object' && 'me' in value ? value.me : null
      const id = me && typeof me === 'object' && 'id' in me && typeof me.id === 'string' ? me.id : undefined
      if (!id || owner && owner !== id) throw new TypeError('Не удалось подтвердить владельца сохранённых данных.')
      owner = id
    }
    return owner
  }

  /** Credential rotation never enters authStarted, creates an epoch, pauses sockets or clears personal snapshots. */
  async refresh(epoch: string, revision?: number, signal?: AbortSignal, origin = typeof location === 'undefined' ? 'https://tasks.test' : location.origin, onlyIfAvailable = false): Promise<Response> {
    await this.ready
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!this.refreshing) {
      const run = () => this.refreshUnderLock(epoch, revision, origin)
      // A cancelled request may still own the cookie lock until its real fetch/body settles. Do not wait on it from a private read.
      const work = (onlyIfAvailable
        ? availableOriginLock(COOKIE_EXCHANGE_LOCK, run).then((result) => result.value ?? recoveryUnavailable())
        : originLock(COOKIE_EXCHANGE_LOCK, run)).catch(() => recoveryUnavailable())
      this.refreshing = work
      void work.finally(() => { if (this.refreshing === work) this.refreshing = undefined })
    }
    const response = (await this.refreshing).clone()
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    return response
  }

  /** Call only while owning COOKIE_EXCHANGE_LOCK. An own-password effect may retain its own admission. */
  private async refreshUnderLock(epoch: string, revision: number | undefined, origin: string, ownedAdmissionId?: string): Promise<Response> {
    await this.reload()
    if (this.state.epoch !== epoch) return this.unauthorized(true)
    if (this.state.ended) return this.unauthorized()
    const doubts = this.doubts()
    // A prepared future sign-in must run first. Only settled uncertainty can be resolved by a binding probe.
    if (Object.entries(this.entries(this.state)).some(([id, entry]) => id !== ownedAdmissionId && entry.phase !== 'in-doubt')) return recoveryUnavailable()
    // Same-user is insufficient: a successful but unread sign-in can have created a different family.
    if (doubts.length && (!this.state.userId || !this.state.sessionId)) return recoveryUnavailable()
    if (!doubts.length && revision !== undefined && revision !== (this.state.credentialRevision ?? 0)) return recoveryResponse(new Response(null, { status: 204 }))
    const userId = await this.offlineOwner(origin)
    const headers = new Headers({ Accept: 'application/json' })
    if (userId) headers.set('x-tm-expected-user', userId)
    if (this.state.sessionId) headers.set('x-tm-expected-session', this.state.sessionId)
    const response = await completeExchange(this.fetcher, new Request(new URL('/api/auth/refresh', origin), {
      method: 'POST', credentials: 'same-origin', headers,
    }), AUTH_TIMEOUT_MS)
    await this.reload()
    if (this.state.epoch !== epoch) return this.unauthorized(true)
    if (response.status === 401) {
      if (!await isAuthFailure(response)) return recoveryUnavailable()
      await this.end(true, epoch)
      return recoveryResponse(this.stamp(response, epoch))
    }
    if (response.status !== 200 || !(response.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')) return recoveryUnavailable()
    const answer: unknown = await response.clone().json().catch(() => null)
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!answer || typeof answer !== 'object' || !('userId' in answer) || typeof answer.userId !== 'string' || !uuid.test(answer.userId) ||
      !('sessionId' in answer) || typeof answer.sessionId !== 'string' || !uuid.test(answer.sessionId)) return recoveryUnavailable()
    const identity = answer as WebRefreshResponse
    if (userId && userId !== identity.userId || this.state.sessionId && this.state.sessionId !== identity.sessionId) {
      await this.end(true, epoch)
      return recoveryResponse(this.unauthorized())
    }
    const next = { ...this.state, userId: identity.userId, sessionId: identity.sessionId, credentialRevision: (this.state.credentialRevision ?? 0) + 1 }
    if (!await this.persist(next, epoch, (entries) => {
      for (const [id, observed] of doubts) {
        const entry = entries[id]
        if (entry?.phase === 'in-doubt' && entry.owner === observed.owner && entry.epoch === observed.epoch) delete entries[id]
      }
    })) return this.unauthorized(true)
    this.state = next
    return recoveryResponse(this.stamp(response, epoch))
  }

  /** A cacheable /auth/me cannot prove that a new WebSocket handshake has live access. */
  async probe(origin: string, epoch: string, signal?: AbortSignal): Promise<Response> {
    return this.network(new Request(new URL(AUTH_CHECK_PATH, origin), {
      credentials: 'same-origin', headers: { Accept: 'application/json', [SESSION_EPOCH_HEADER]: epoch }, signal,
    }))
  }

  /** SW-own fetches use this path too; they are not intercepted by the worker's fetch routes. */
  async network(request: Request, internalExchangeEpoch?: string): Promise<Response> {
    const url = new URL(request.url)
    if (!internalExchangeEpoch && request.method === 'GET' && isProtectedApi(url.pathname) && !url.pathname.startsWith('/api/auth/') && url.pathname !== WORKSPACE_PATH) {
      await this.ready
      await this.reload()
      const key = `${this.state.epoch}|${request.url}`
      const version = `${this.state.credentialRevision ?? 0}|${this.state.contentRevision ?? 0}`
      const response = await this.networkReads.run(key, version, async signal => {
        const result = await this.networkOnce(new Request(request, { signal }))
        if (result.status === 429 || result.status >= 500) this.networkReads.defer(key, Math.max(5000, retryAfterMs(result.headers.get('Retry-After'))))
        // networkOnce includes the complete body and rechecks the session before returning.
        return result
      }, request.signal)
      return response.status === 0 ? response : response.clone()
    }
    return this.networkOnce(request, internalExchangeEpoch)
  }

  private async networkOnce(request: Request, internalExchangeEpoch?: string): Promise<Response> {
    await this.ready
    await this.reload()
    if (request.signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (!isProtectedApi(new URL(request.url).pathname)) return this.fetcher(request)
    const epoch = this.state.epoch
    const background = new URL(request.url).pathname === '/api/diagnostics' && request.headers.get('x-tm-diagnostics-only') === '1'
    const expected = request.headers.get(SESSION_EPOCH_HEADER)
    const cleanup = Boolean(internalExchangeEpoch && (epoch === internalExchangeEpoch || (this.state.ended && this.state.previousEpoch === internalExchangeEpoch)))
    if (expected && expected !== epoch && !cleanup) return this.unauthorized(true)
    if (!internalExchangeEpoch) await this.reconcileOrphans()
    if (epoch !== this.state.epoch) return this.unauthorized(true)
    if (!internalExchangeEpoch && !this.authPending && this.doubts().length) {
      if (background) return this.busy()
      if (!this.state.userId || !this.state.sessionId) return this.busy()
      const recovered = await this.refresh(epoch, undefined, request.signal, new URL(request.url).origin, true)
      if (!recovered.ok) return this.stamp(recovered, epoch)
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
    }
    if ((this.authPending || this.barrier()) && !cleanup) return this.busy()
    if (this.state.ended && !cleanup) return this.unauthorized()
    const credentialRevision = this.state.credentialRevision ?? 0
    // Clone BEFORE dispatch: the body of the original Request becomes consumed by fetch.
    let replay: Request | undefined
    if (hasReplayableBody(request)) {
      try { replay = request.clone() } catch { /* A used or non-replayable body must never be resent. */ }
    }
    const dispatched = cleanup ? { started: true, stale: false, value: this.fetcher(request) } : await this.privateDispatch(epoch, () => this.fetcher(request))
    if (!dispatched.started) return dispatched.stale ? this.unauthorized(true) : this.busy()
    let response = await dispatched.value!
    await this.reload()
    if (epoch !== this.state.epoch) return this.unauthorized(true)
    if ((this.authPending || this.barrier()) && !cleanup) return this.busy()
    if (response.status === 401 && !background && !cleanup && !response.headers.has(SESSION_STALE_HEADER)) {
      const recovered = await this.refresh(epoch, credentialRevision, request.signal, new URL(request.url).origin)
      if (!recovered.ok) return this.stamp(recovered, epoch)
      await this.reload()
      if (this.state.epoch !== epoch || this.state.ended) return this.unauthorized(true)
      if (!replay || !canRepeatAfter401(request, response)) return recoveryResponse(this.stamp(response, epoch), 'not-repeated')
      if (request.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const repeated = await this.privateDispatch(epoch, () => this.fetcher(replay))
      if (!repeated.started) return repeated.stale ? this.unauthorized(true) : this.busy()
      response = await repeated.value!
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
      if (this.authPending || this.barrier()) return this.busy()
      if (response.status === 401 && !response.headers.has(SESSION_STALE_HEADER)) {
        if (!await isAuthFailure(response)) return recoveryUnavailable()
        await this.end(true, epoch)
      }
    }
    if ((this.authPending || this.barrier()) && !cleanup) return this.busy()
    if (response.status !== 0) {
      const body = await response.blob()
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
      if ((this.authPending || this.barrier()) && !cleanup) return this.busy()
      return recoveryResponse(this.stamp(new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers }), epoch))
    }
    return recoveryResponse(this.stamp(response, epoch))
  }

  /** Serialize headers, Set-Cookie and full bodies together, with an abort bound before the next exchange is admitted. */
  auth(request: Request, beforeLogout?: (epoch: string) => Promise<void>, waitUntil: (work: Promise<unknown>) => void = work => { void work.catch(() => undefined) }): Promise<Response> {
    if (new URL(request.url).pathname === '/api/auth/refresh') return this.ready.then(() => {
      const raw = request.headers.get(CREDENTIAL_REVISION_HEADER)
      const revision = raw === null ? undefined : Number(raw)
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) return recoveryUnavailable()
      return this.refresh(request.headers.get(SESSION_EPOCH_HEADER) ?? this.state.epoch, revision, request.signal, new URL(request.url).origin)
    })
    const id = request.headers.get(AUTH_PAUSE_HEADER)
    const start = SESSION_START.test(new URL(request.url).pathname)
    const ownPassword = new URL(request.url).pathname === '/api/auth/own-password'
    const replayOwnPassword = ownPassword ? request.clone() : undefined
    const admission = id ? this.admissions.get(id) : undefined
    if ((start || ownPassword) && (!admission || admission.epoch !== request.headers.get(SESSION_EPOCH_HEADER))) return this.ready.then(() => this.unauthorized(true))
    if (admission) clearTimeout(admission.timer)
    this.authPending += 1
    let settled = false
    const run = async () => {
      await this.ready
      await this.reload()
      const expected = request.headers.get(SESSION_EPOCH_HEADER)
      const epoch = expected ?? this.state.epoch
      const logout = /^\/api\/auth\/logout(-all)?$/.test(new URL(request.url).pathname)
      const allowed = epoch === this.state.epoch || (logout && this.state.ended && this.state.previousEpoch === epoch)
      if (!allowed) return this.unauthorized(true)
      const controller = new AbortController()
      const aborted = () => controller.abort()
      request.signal.addEventListener('abort', aborted, { once: true })
      const timer = setTimeout(aborted, AUTH_TIMEOUT_MS)
      const checkAbort = () => { if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError') }
      let dispatched = false
      try {
        const work = (async () => {
          if (logout && beforeLogout) await beforeLogout(epoch)
          if (request.signal.aborted) aborted()
          checkAbort()
          if (id) {
            if (!await this.dispatchAdmission(id, epoch)) return this.unauthorized(true)
            checkAbort()
            if (this.state.epoch !== epoch) return this.unauthorized(true)
          }
          dispatched = true
          let response = await this.fetcher(new Request(request, { signal: controller.signal }))
          if (ownPassword && response.status === 401 && !response.headers.has(SESSION_STALE_HEADER)) {
            // Reuse the existing binding/rotation policy while retaining this effect's lock. A write is
            // repeated only with the server's proof that its first attempt never reached the handler.
            const recovered = await this.refreshUnderLock(epoch, undefined, new URL(request.url).origin, id!)
            if (!recovered.ok) return this.stamp(recovered, epoch)
            checkAbort()
            await this.reload()
            if (this.state.epoch !== epoch || this.state.ended) return this.unauthorized(true)
            if (!canRepeatAfter401(replayOwnPassword!, response)) return recoveryResponse(this.stamp(response, epoch), 'not-repeated')
            response = await this.fetcher(new Request(replayOwnPassword!, { signal: controller.signal }))
            if (response.status === 401 && !response.headers.has(SESSION_STALE_HEADER)) {
              if (!await isAuthFailure(response)) return recoveryUnavailable()
              await this.end(true, epoch)
            }
          }
          checkAbort()
          const body = await response.blob()
          checkAbort()
          const complete = new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers })
          await this.reload()
          if (logout) {
            await this.end(false, epoch)
            return this.stamp(complete, epoch)
          }
          if (this.state.epoch !== epoch) { settled = this.state.ended; return this.unauthorized(true) }
          if (SESSION_START.test(new URL(request.url).pathname) && await confirmsSessionStart(complete)) {
            checkAbort()
            const identity = await complete.clone().json() as { me: { id: string } }
            const next = await this.start(epoch, () => !controller.signal.aborted && Boolean(id && this.admissions.has(id)), id ?? undefined, identity.me.id)
            settled = Boolean(next)
            checkAbort()
            return next ? this.stamp(complete, next.epoch) : this.unauthorized(true)
          }
          settled = !start || await confirmsUnchangedCookies(complete)
          if (start && !settled && id) await this.markInDoubt(id, epoch)
          return this.stamp(complete, epoch)
        })()
        return await work
      } catch (error) {
        // Even fetch rejection can follow Set-Cookie. Keep A's snapshots but quarantine its private network traffic.
        await this.reload()
        if (!dispatched) settled = true
        if (this.state.ended && this.state.epoch !== epoch) settled = true
        if (start && dispatched && !settled && id) await this.markInDoubt(id, epoch)
        await this.mutations // Includes compensation if abort overlapped a pending active-state Cache.put.
        throw error
      } finally {
        clearTimeout(timer)
        request.signal.removeEventListener('abort', aborted)
      }
    }
    let deliver!: (response: Response) => void, rejectDelivery!: (error: unknown) => void, acknowledge!: () => void
    const delivered = ownPassword ? new Promise<Response>((resolve, reject) => { deliver = resolve; rejectDelivery = reject }) : undefined
    const acknowledged = ownPassword ? new Promise<void>(resolve => { acknowledge = resolve }) : undefined
    const exchange = this.exchanges.then(async () => {
      await this.ready
      return originLock(COOKIE_EXCHANGE_LOCK, async () => {
        try {
          const response = await run()
          if (ownPassword) {
            // Keep both the durable admission and the cookie lock until the page has validated/published
            // the response. AUTH_FINISHED and another tab's probe cannot overtake this HTTP result.
            deliver(response)
            let timer: ReturnType<typeof setTimeout> | undefined
            const abandoned = new Promise<'abandoned'>(resolve => { timer = setTimeout(() => resolve('abandoned'), AUTH_EFFECT_ACK_TIMEOUT_MS) })
            try {
              if (await Promise.race([acknowledged!.then(() => 'acknowledged'), abandoned]) === 'abandoned') await this.end(true, admission!.epoch)
              // ACK confirms consumption even for an early return (for example an unrepeatable401).
              // This effect never starts another identity; its admission must not survive delivery.
              settled = true
            } finally { clearTimeout(timer) }
          }
          return response
        } catch (error) { rejectDelivery?.(error); throw error }
        finally { if (id) await this.release(id, settled) }
      }, request.signal)
    })
    this.exchanges = exchange.catch(() => undefined)
    const completed = exchange.finally(async () => {
      this.authPending -= 1
      if (id && this.admissions.has(id)) await this.release(id, settled)
      if (id) this.effectAcks.delete(id)
    })
    if (ownPassword) {
      this.effectAcks.set(id!, { epoch: admission!.epoch, acknowledge, completed })
      // A queued abort can reject before run() starts.
      void completed.catch(rejectDelivery)
      waitUntil(completed)
      return delivered!
    }
    return completed
  }

  async completeEffect(id: string, epoch: string): Promise<void> {
    const effect = this.effectAcks.get(id)
    if (!effect || effect.epoch !== epoch) return
    effect.acknowledge()
    await effect.completed.catch(() => undefined)
  }

  async cancelOwned(id: string, epoch?: string): Promise<void> {
    await this.ready
    const admission = this.admissions.get(id)
    if (this.state.authOwner === id && (!epoch || epoch === this.state.epoch)) await this.end(true, this.state.epoch)
    else if (admission?.epoch === this.state.epoch) await this.markInDoubt(id, admission.epoch)
    await this.release(id)
  }

  /** Only a first controller may adopt a successful auth which was dispatched before it existed. */
  async bootstrap(id: string, userId: string, origin: string): Promise<SessionState | null> {
    await this.ready
    const epoch = this.state.epoch
    if (!this.state.bootstrap || this.state.ended || !await this.admit(id, epoch)) return null
    const admission = this.admissions.get(id)!
    clearTimeout(admission.timer)
    this.authPending += 1
    let settled = false
    const run = async () => {
      if (!this.state.bootstrap || this.state.ended || this.state.epoch !== epoch) return null
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS)
      try {
        const work = (async () => {
          if (!await this.dispatchAdmission(id, epoch)) return null
          if (controller.signal.aborted || this.state.epoch !== epoch) return null
          // The origin comes from the worker itself, never from the page's message.
          const response = await this.network(new Request(new URL('/api/auth/me', origin), {
            credentials: 'same-origin', headers: { Accept: 'application/json', [SESSION_EPOCH_HEADER]: epoch }, signal: controller.signal,
          }), epoch)
          if (!await confirmsSessionStart(response)) return null
          const body = await response.json() as { me: { id: string } }
          if (body.me.id !== userId || this.state.epoch !== epoch || this.state.ended || controller.signal.aborted) return null
          return this.start(epoch, () => !controller.signal.aborted && this.admissions.has(id), id)
        })()
        const next = await work
        if (!next) await this.end(true, epoch)
        return next
      } catch (error) {
        await this.end(true, epoch)
        await this.mutations
        throw error
      } finally { clearTimeout(timer) }
    }
    const exchange = this.exchanges.then(() => originLock(COOKIE_EXCHANGE_LOCK, async () => {
      try {
        const next = await run()
        settled = Boolean(next) || this.state.ended
        return next
      } finally {
        await this.reload()
        if (this.state.ended) settled = true
        await this.release(id, settled)
      }
    }))
    this.exchanges = exchange.catch(() => undefined)
    try { return await exchange } finally {
      this.authPending -= 1
      if (this.admissions.has(id)) await this.release(id, settled)
    }
  }

  async snapshot(request: Request, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
    await this.ready
    await this.reload()
    const epoch = this.state.epoch
    const expected = request.headers.get(SESSION_EPOCH_HEADER)
    if (expected && expected !== epoch) return this.unauthorized(true)
    await this.reconcileOrphans()
    if (epoch !== this.state.epoch) return this.unauthorized(true)
    if (!this.authPending && this.doubts().length) {
      if (!this.state.userId || !this.state.sessionId) return this.busy()
      const recovered = await this.refresh(epoch, undefined, request.signal, new URL(request.url).origin, true)
      if (!recovered.ok) return this.stamp(recovered, epoch)
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
    }
    if (this.authPending || this.barrier()) return this.busy()
    if (this.state.ended) return this.unauthorized()
    const revision = this.state.contentRevision ?? 0
    const stale = () => new URL(request.url).pathname === WORKSPACE_PATH && revision !== (this.state.contentRevision ?? 0)
    let fallbackUsed = false
    const cache = await this.storage.open(API_CACHE)
    const cached = await cache.match(request)
    await this.reload()
    if (epoch !== this.state.epoch) return this.unauthorized(true)
    if (stale()) return this.contentChanged()
    if (this.authPending || this.barrier()) return this.busy()
    const snapshotKey = `${epoch}|${request.url}`
    const network = this.snapshotReads.run(snapshotKey, new URL(request.url).pathname === WORKSPACE_PATH ? String(revision) : 'identity', async signal => {
      // The worker owns this read: one page cancelling its fetch must not cancel another page's copy.
      const response = await this.network(new Request(request, { signal }))
      if (response.status === 429 || response.status >= 500) this.snapshotReads.defer(snapshotKey, Math.max(5000, retryAfterMs(response.headers.get('Retry-After'))))
      if (epoch !== this.state.epoch) return this.unauthorized(true)
      if (this.authPending || this.barrier()) return this.busy()
      if (response.status === 401) {
        return this.stamp(response, epoch)
      }
      if (stale()) return this.contentChanged()
      const body = await response.blob()
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
      if (stale()) return this.contentChanged()
      if (this.authPending || this.barrier()) return this.busy()
      const complete = this.stamp(new Response([204, 205, 304].includes(response.status) ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers }), epoch)
      if (isOfflineCacheable(complete)) {
        const headers = new Headers(complete.headers)
        headers.set(CACHED_AT_HEADER, new Date().toISOString())
        const saved = new Response(body, { status: complete.status, statusText: complete.statusText, headers })
        await this.mutate(() => originLock(SESSION_JOURNAL_LOCK, async () => {
          const durable = await (await this.storage.open(SESSION_CACHE)).match(STATE_PATH)
          const canonical: unknown = durable ? await durable.json().catch(() => null) : null
          if (isSessionState(canonical) && canonical.epoch === epoch && !canonical.ended &&
            (new URL(request.url).pathname !== WORKSPACE_PATH || (canonical.contentRevision ?? 0) === revision) &&
            Object.keys(this.entries(canonical)).length === 0 && epoch === this.state.epoch && !stale()) await cache.put(request, saved)
        })).catch(() => undefined)
        if (fallbackUsed && epoch === this.state.epoch) await this.updated()
      }
      return epoch !== this.state.epoch ? this.unauthorized(true) : stale() ? this.contentChanged() : complete
    }).then(response => response.status === 0 ? response : response.clone())
    waitUntil(network.catch(() => undefined))
    if (!cached) return network
    let timer: ReturnType<typeof setTimeout> | undefined
    const fallback = async () => {
      await this.reload()
      if (epoch !== this.state.epoch) return this.unauthorized(true)
      if (stale()) return this.contentChanged()
      if (this.authPending || this.barrier()) return this.busy()
      fallbackUsed = true
      return this.stamp(cached, epoch)
    }
    try {
      return await Promise.race([
        network.catch(fallback),
        new Promise<Response>((resolve) => { timer = setTimeout(() => resolve(fallback()), SNAPSHOT_TIMEOUT_MS) }),
      ])
    } finally { clearTimeout(timer) }
  }
}
