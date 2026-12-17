/** One real read and one coalesced follow-up per resource. Versions never create parallel flights. */
interface Job {
  version: string
  work: (signal: AbortSignal) => Promise<unknown>
  promise: Promise<unknown>
  resolve(value: unknown): void
  reject(error: unknown): void
  controller: AbortController
  settled: boolean
}
interface Entry { active?: Job; queued?: Job; timer?: ReturnType<typeof setTimeout>; until: number; failures: number }
export const READ_DEADLINE_MS = 45_000
export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0
  const seconds = Number(value)
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now
  return Number.isFinite(delay) ? Math.max(0, Math.min(300_000, delay)) : 0
}
function abortError(): DOMException { return new DOMException('Aborted', 'AbortError') }
function retryable(error: unknown): boolean {
  if (error instanceof TypeError) return true
  if (error instanceof DOMException) return error.name === 'TimeoutError'
  const status = (error as { status?: number } | null)?.status
  return status === 429 || (typeof status === 'number' && status >= 500)
}
export class ReadGate {
  private readonly entries = new Map<string, Entry>()
  constructor(private readonly canStart: () => boolean = () => true, private readonly deadline = READ_DEADLINE_MS) {}

  run<T>(key: string, version: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError())
    let entry = this.entries.get(key)
    if (!entry) {
      // Request keys can contain search parameters. Bound their lifetime/cardinality and never log them.
      for (const [oldKey, old] of this.entries) if (!old.active && !old.queued && old.until <= Date.now()) this.entries.delete(oldKey)
      if (this.entries.size >= 256) return Promise.reject(new TypeError('Слишком много одновременных загрузок.'))
      entry = { until: 0, failures: 0 }
      this.entries.set(key, entry)
    }
    let job = entry.active?.version === version && !entry.active.settled && !entry.queued ? entry.active : entry.queued
    if (job && job === entry.queued) { job.version = version; job.work = work }
    if (!job) {
      let resolve!: Job['resolve']; let reject!: Job['reject']
      const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no })
      job = { version, work, promise, resolve, reject, controller: new AbortController(), settled: false }
      entry.queued = job
      void promise.catch(() => {})
      this.pump(key, entry)
    }
    if (!signal) return job.promise as Promise<T>
    const joined = job.promise
    // A departing reader cancels its wait, never a read still needed by another tab/component.
    return new Promise<T>((resolve, reject) => {
      const abort = () => { cleanup(); reject(abortError()) }
      const cleanup = () => signal.removeEventListener('abort', abort)
      signal.addEventListener('abort', abort, { once: true })
      void joined.then(value => { cleanup(); resolve(value as T) }, error => { cleanup(); reject(error) })
      if (signal.aborted) abort()
    })
  }

  defer(key: string, delayMs: number): void {
    const entry = this.entries.get(key)
    if (entry) entry.until = Math.max(entry.until, Date.now() + Math.max(0, Math.min(delayMs, 300_000)))
  }

  clear(reason: unknown = abortError()): void {
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer)
      entry.queued?.reject(reason)
      entry.active?.reject(reason)
      entry.active?.controller.abort(reason)
    }
    this.entries.clear()
  }

  private pump(key: string, entry: Entry): void {
    if (entry.active || entry.timer || !entry.queued) return
    const delay = entry.until - Date.now()
    if (delay > 0) { entry.timer = setTimeout(() => { entry.timer = undefined; this.pump(key, entry) }, delay); return }
    const job = entry.queued
    entry.queued = undefined
    if (!this.canStart()) { job.reject(abortError()); if (!entry.failures) this.entries.delete(key); return }
    entry.active = job
    let timedOut = false
    const failed = (error: unknown) => {
      if (retryable(error)) {
        entry.failures++
        entry.until = Math.max(entry.until, Date.now() + Math.min(60_000, 5000 * 2 ** Math.min(entry.failures - 1, 4)))
      }
      job.settled = true
      job.reject(error)
    }
    const timer = setTimeout(() => {
      timedOut = true
      const error = new DOMException('Read timed out', 'TimeoutError')
      job.controller.abort(error)
      failed(error)
      // Keep the slot occupied until the real operation settles, even if a transport ignores abort.
    }, this.deadline)
    void Promise.resolve().then(() => job.work(job.controller.signal)).then(value => {
      if (!timedOut) { entry.failures = 0; job.settled = true; job.resolve(value) }
    }, error => { if (!timedOut) failed(error) }).finally(() => {
      clearTimeout(timer)
      entry.active = undefined
      if (this.entries.get(key) !== entry) return
      if (entry.queued) this.pump(key, entry)
      else if (!entry.failures && entry.until <= Date.now()) this.entries.delete(key)
    })
  }
}
