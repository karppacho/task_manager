import { API_CACHE, AUTH_BEGIN, AUTH_BOOTSTRAP, AUTH_CANCEL, AUTH_EFFECT_COMPLETE, AUTH_FINISHED, isCompatibleSessionState, isSessionState, newSessionEpoch, SESSION_ENDED, SESSION_STATE, type SessionState } from './shared'
import { authPaused, authPauseRevision, beginAuthPause, finishAuthPause, hasAuthPause, reconcileAuthPauses, refreshAuthPause } from './authPause'
import { activeSessionWorker, nativeSessionOwner, nativeSessionState, onNativeSessionEnded } from './sessionTransport'

const STORAGE_KEY = 'tm-session-state'
let state: SessionState = readState() ?? { epoch: '', ended: false, expired: false }
const listeners = new Set<(expired: boolean) => void>()
// A revoke may arrive before the reply which would introduce its target epoch to this document.
const revokedEpochs = new Set<string>()

/** Authentication comparisons deliberately exclude the worker's independent snapshot content counter. */
function authenticationState(value: SessionState): SessionState {
  return { epoch: value.epoch, ended: value.ended, expired: value.expired, ...(value.previousEpoch ? { previousEpoch: value.previousEpoch } : {}) }
}

function readState(): SessionState | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    const value: unknown = raw ? JSON.parse(raw) : null
    if (isSessionState(value)) return authenticationState(value)
    // Preserve a revocation written by the previous page version until the worker's read-only handshake supplies its epoch.
    if (value && typeof value === 'object' && 'ended' in value && value.ended === true) return { epoch: '', ended: true, expired: true }
    return null
  } catch { return null }
}
const current = (): SessionState => readState() ?? state
export const sessionEpoch = (): string => current().epoch
/** Includes the local ended bit, so a pending auth response cannot undo an explicit logout before its worker acknowledgement. */
export const sessionRevision = (): string => JSON.stringify(authenticationState(current())) + '|' + authPauseRevision(current().epoch)
export const sessionEnded = (): boolean => current().ended
export const isCurrentSession = (revision: string): boolean => !sessionEnded() && !authPaused(sessionEpoch()) && sessionRevision() === revision

function save(next: SessionState): void {
  state = authenticationState(next)
  try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state)) } catch { /* Private browsing may disable storage. */ }
}
function clearPersonalCache(): void {
  if (typeof caches !== 'undefined') void caches.delete(API_CACHE).catch(() => undefined)
}
function closeScreens(expired: boolean): void {
  for (const listener of [...listeners]) listener(expired)
}
const controller = () => typeof navigator === 'undefined' ? undefined : navigator.serviceWorker?.controller

/** A read-only handshake never writes page state back into the worker. */
async function workerState(message: object = { type: SESSION_STATE }, timeout = 1500): Promise<(SessionState & { admitted?: boolean; accepted?: boolean; authIds: string[] }) | null> {
  const worker = await activeSessionWorker()
  if (!worker) return 'type' in message && message.type === SESSION_STATE ? await nativeSessionState() as (SessionState & { authIds: string[] }) | null : null
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => {
      channel.port1.close()
      reject(new TypeError('Не удалось проверить состояние сеанса. Обновите приложение и повторите попытку.'))
    }, timeout)
    channel.port1.onmessage = (event: MessageEvent) => {
      clearTimeout(timer)
      channel.port1.close()
      if (isCompatibleSessionState(event.data)) resolve(event.data)
      else reject(new TypeError('Не удалось проверить состояние сеанса. Обновите приложение и повторите попытку.'))
    }
    worker.postMessage(message, [channel.port2])
  })
}

/** An active older worker remains the only exchange owner. Never bypass it with a native password write. */
export async function supportsOwnPasswordEffect(): Promise<boolean> {
  if (!await activeSessionWorker()) return true
  try { return (await workerState())?.ownPasswordEffectProtocol === 1 } catch { return false }
}

/** Capture before a native XHR starts, so a delayed401 cannot rotate a generation already repaired by another owner. */
export async function sessionCredentialRevision(epoch: string): Promise<number> {
  const remote = await workerState()
  if (!remote || remote.epoch !== epoch || remote.ended || remote.authIds.length) throw new TypeError('Вход уже обновляется. Повторите запрос.')
  return remote.credentialRevision ?? 0
}

export async function synchronizeSession(): Promise<void> {
  const revision = sessionRevision()
  const previous = current()
  const pauseRevision = authPauseRevision(previous.epoch)
  const remote = await workerState()
  if (!remote || sessionRevision() !== revision) return
  // A handshake may learn a new epoch, but only a confirmed auth response can lift this page's known local logout.
  const canonical = { epoch: remote.epoch, ended: remote.ended, expired: remote.expired, previousEpoch: remote.previousEpoch }
  const next = (previous.ended || revokedEpochs.has(remote.epoch)) && !remote.ended ? { ...canonical, ended: true, expired: previous.expired } : canonical
  if (JSON.stringify(next) !== JSON.stringify(previous)) {
    save(next)
    if (next.ended) clearPersonalCache()
    if (previous.epoch || next.ended) closeScreens(next.expired)
  }
  reconcileAuthPauses(previous.epoch, remote.authIds, pauseRevision)
}

export async function prepareAuthPause(epoch: string): Promise<string> {
  const id = beginAuthPause(epoch)
  try {
    const reply = await workerState({ type: AUTH_BEGIN, id, epoch })
    if (reply && !reply.admitted) throw new TypeError('Вход уже обновляется. Повторите попытку.')
    refreshAuthPause(id, epoch) // The admission acknowledgement may follow another document's orphan-record reconciliation.
    return id
  } catch (error) { finishAuthPause(id); throw error }
}

function applyFinished(epoch: string, remote: SessionState): boolean {
  const previous = current()
  if (previous.epoch !== epoch) return previous.epoch === remote.epoch
  // The worker can finish before fetch delivers the confirmed identity to its owner. Keep every old socket paused until then.
  if (!remote.ended && remote.epoch !== epoch) return false
  const next = {
    epoch: remote.epoch, ended: remote.ended || previous.ended || revokedEpochs.has(remote.epoch),
    expired: remote.expired || previous.expired, previousEpoch: remote.previousEpoch,
  }
  if (JSON.stringify(next) === JSON.stringify(previous)) return true
  save(next)
  if (next.ended) clearPersonalCache()
  closeScreens(next.expired)
  return true
}

export async function completeAuthPause(id: string, epoch: string, ownPassword = false): Promise<void> {
  try {
    if (ownPassword) {
      const worker = await activeSessionWorker()
      if (worker) await workerState({ type: AUTH_EFFECT_COMPLETE, id, epoch })
      else await nativeSessionOwner().completeEffect(id, epoch)
    }
    const remote = await workerState()
    if (remote) applyFinished(epoch, remote)
  } finally { finishAuthPause(id) }
}

export function cancelAuthPause(id: string, epoch?: string): void {
  controller()?.postMessage({ type: AUTH_CANCEL, id, epoch })
}

/** A first-install response bypassed the worker; independently confirm that exact identity through its fresh controller. */
export async function bootstrapSession(id: string, userId: string, expectedRevision: string): Promise<boolean> {
  const expectedAuthority = expectedRevision.split('|')[0]
  if (sessionRevision().split('|')[0] !== expectedAuthority) return false
  try {
    const remote = await workerState({ type: AUTH_BOOTSTRAP, id, userId }, 18000)
    if (!remote?.accepted || remote.ended || revokedEpochs.has(remote.epoch) || sessionRevision().split('|')[0] !== expectedAuthority) {
      cancelAuthPause(id, remote?.epoch)
      return false
    }
    save({ epoch: remote.epoch, ended: false, expired: false })
    return true
  } catch (error) { cancelAuthPause(id); throw error }
}

/** The target epoch is checked in both directions. Delayed END(A) must not touch B's state, cache or socket. */
export function endSession(expired = true, tellWorker = true, expectedEpoch = sessionEpoch()): void {
  if (current().epoch !== expectedEpoch) return
  const worker = controller()
  const previous = current()
  // A repeated local logout must still invalidate an auth begun from an already-ended page, before the worker acknowledges it.
  save({ ...previous, epoch: worker && !previous.ended ? expectedEpoch : newSessionEpoch(), ended: true, expired, previousEpoch: expectedEpoch })
  clearPersonalCache()
  closeScreens(expired)
  if (tellWorker && worker) worker.postMessage({ type: SESSION_ENDED, epoch: expectedEpoch, expired })
  else if (tellWorker) void activeSessionWorker().then((active) => {
    if (active) active.postMessage({ type: SESSION_ENDED, epoch: expectedEpoch, expired })
    else if (typeof caches !== 'undefined' && typeof caches.open === 'function') return nativeSessionOwner().end(expired, expectedEpoch)
  }).catch(() => undefined)
}

/** Adopt precisely the epoch of this confirmed response, after verifying that the worker has not already moved on. */
export async function startSession(epoch?: string, expectedRevision = sessionRevision()): Promise<boolean> {
  const owner = await activeSessionWorker()
  if (!owner) {
    if (sessionRevision().split('|')[0] !== expectedRevision.split('|')[0]) return false
    if (epoch) {
      const remote = await nativeSessionState()
      if (!remote || remote.epoch !== epoch || remote.ended) return false
      save(remote)
    } else save({ epoch: newSessionEpoch(), ended: false, expired: false })
    return true
  }
  if (!epoch || revokedEpochs.has(epoch)) return false
  const remote = await workerState()
  if (!remote || remote.epoch !== epoch || remote.ended || revokedEpochs.has(epoch)) return false
  const local = current()
  if (sessionRevision().split('|')[0] !== expectedRevision.split('|')[0] && !(local.epoch === epoch && !local.ended)) return false
  save({ epoch: remote.epoch, ended: false, expired: false })
  return true
}

onNativeSessionEnded((epoch, remote) => {
  if (current().epoch !== epoch) return
  revokedEpochs.add(epoch)
  save(remote)
  clearPersonalCache()
  closeScreens(remote.expired)
})

export function onSessionEnded(listener: (expired: boolean) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return
    const next = readState()
    if (!next || JSON.stringify(next) === JSON.stringify(state)) return
    state = next
    if (next.ended) clearPersonalCache()
    closeScreens(next.expired)
  })
  navigator.serviceWorker?.addEventListener('message', (event: MessageEvent) => {
    const message = event.data
    if (message?.type === AUTH_FINISHED && typeof message.id === 'string' && typeof message.epoch === 'string' && isSessionState(message.state)) {
      if (hasAuthPause(message.id, message.epoch)) {
        if (applyFinished(message.epoch, message.state)) finishAuthPause(message.id)
      }
      return
    }
    if (message?.type !== SESSION_ENDED || typeof message.epoch !== 'string' || !isSessionState(message.state) || !message.state.ended) return
    revokedEpochs.add(message.epoch)
    if (message.epoch !== current().epoch) return
    save(message.state)
    clearPersonalCache()
    closeScreens(message.state.expired)
  })
  navigator.serviceWorker?.addEventListener('controllerchange', () => {
    if (authPaused(sessionEpoch())) return // A first-controller auth owns its own bootstrap/adoption CAS.
    void synchronizeSession().catch(() => closeScreens(true))
  })
}
