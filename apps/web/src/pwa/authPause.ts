const PREFIX = 'tm-auth-pause:'
const REVISION_KEY = 'tm-auth-revision:current'
type Phase = 'prepared' | 'admitted'
type Pause = { id: string; epoch: string; version: string; phase: Phase }
type PauseRecord = { key: string; pause: Pause }
const listeners = new Set<() => void>()
const notify = () => { for (const listener of [...listeners]) listener() }
const unavailable = () => new TypeError('Не удалось безопасно обновить вход. Разрешите хранилище сайта и повторите попытку.')
const keyOf = (pause: Pause) => `${PREFIX}${pause.id}:${pause.version}:${pause.phase}`

function storage(): Storage {
  try {
    if (globalThis.localStorage) return globalThis.localStorage
  } catch { /* Auth must not proceed with a document-only fallback. */ }
  throw unavailable()
}

function records(store: Storage): PauseRecord[] {
  const keys: string[] = []
  const found: PauseRecord[] = []
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i)
    if (key?.startsWith(PREFIX)) keys.push(key)
  }
  for (const key of keys) {
    const raw = store.getItem(key)
    if (!raw) continue
    let value: Partial<Pause> | null
    try { value = JSON.parse(raw) as Partial<Pause> | null } catch { continue }
    if (value && typeof value.id === 'string' && typeof value.epoch === 'string' && typeof value.version === 'string' &&
      (value.phase === 'prepared' || value.phase === 'admitted') && keyOf(value as Pause) === key) {
      found.push({ key, pause: value as Pause })
    }
  }
  return found
}

const revisionOf = (store: Storage, epoch: string) => JSON.stringify([epoch, store.getItem(REVISION_KEY) ?? ''])
const changeRevision = (store: Storage) => store.setItem(REVISION_KEY, globalThis.crypto.randomUUID())

function write(id: string, epoch: string, phase: Phase): void {
  const store = storage()
  const previous = records(store).filter((record) => record.pause.id === id)
  const prepared: Pause = { id, epoch, phase: 'prepared', version: globalThis.crypto.randomUUID() }
  const admitted: Pause = { ...prepared, phase: 'admitted' }
  try {
    // A guard pauses this document's live connection even if a subsequent persistent write fails.
    store.setItem(keyOf(prepared), JSON.stringify(prepared))
    notify()
    changeRevision(store)
    // An admitted key only becomes visible AFTER its new revision. A stale reconciliation can delete the prepared
    // guard while ACK is arriving; its snapshot can never name this later, immutable admitted key.
    if (phase === 'admitted') store.setItem(keyOf(admitted), JSON.stringify(admitted))
    for (const record of previous) store.removeItem(record.key)
    if (phase === 'admitted') store.removeItem(keyOf(prepared))
  } catch {
    // begin/refresh did not return, so the caller must not dispatch auth. Only this operation's own keys are touched.
    for (const key of [keyOf(prepared), keyOf(admitted), ...previous.map((record) => record.key)]) {
      try { store.removeItem(key) } catch { /* A retained pause is safer than uncoordinated auth. */ }
    }
    notify()
    throw unavailable()
  }
  notify()
}

export const authPaused = (epoch: string): boolean => records(storage()).some((record) => record.pause.epoch === epoch)
export const hasAuthPause = (id: string, epoch: string): boolean =>
  records(storage()).some((record) => record.pause.id === id && record.pause.epoch === epoch)
/** A new UUID on every write/refresh/completion; no read-modify-write counter and no completed-record fingerprint ABA. */
export const authPauseRevision = (epoch: string): string => revisionOf(storage(), epoch)
export function beginAuthPause(epoch: string): string {
  const id = globalThis.crypto.randomUUID()
  write(id, epoch, 'prepared')
  return id
}
/** The caller has received a persisted worker admission ACK; this is still coordination, not a session authority. */
export function refreshAuthPause(id: string, epoch: string): void { write(id, epoch, 'admitted') }
export function finishAuthPause(id: string): void {
  const store = storage()
  const own = records(store).filter((record) => record.pause.id === id)
  if (own.length === 0) return
  try {
    changeRevision(store)
    for (const record of own) store.removeItem(record.key)
  } catch { throw unavailable() }
  notify()
}

/** Capture expectedRevision BEFORE a compatible worker handshake. A legacy two-argument caller cannot remove pauses. */
export function reconcileAuthPauses(epoch: string, registered: readonly string[], expectedRevision?: string): void {
  if (expectedRevision === undefined) return
  const store = storage()
  const orphaned = records(store).filter((record) => record.pause.epoch === epoch && !registered.includes(record.pause.id))
  if (revisionOf(store, epoch) !== expectedRevision || orphaned.length === 0) return
  try {
    changeRevision(store)
    // Never finish(id) or rescan here: a later ACK/refresh owns different version keys and must survive this snapshot.
    for (const record of orphaned) store.removeItem(record.key)
  } catch { throw unavailable() }
  notify()
}

export function onAuthPauseChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
if (typeof window !== 'undefined') window.addEventListener('storage', (event) => {
  if (event.key?.startsWith(PREFIX) || event.key === REVISION_KEY) notify()
})
