/** In-memory browser primitives shared by auth unit tests; browser tests still exercise real cookies and Web Locks. */
export function memoryCaches() {
  const entries = new Map<string, Map<string, Response>>()
  const key = (value: RequestInfo | URL) => typeof value === 'string' ? new URL(value, 'https://tasks.test').href : value instanceof URL ? value.href : value.url
  const storage = {
    open: async (name: string) => {
      let items = entries.get(name)
      if (!items) { items = new Map(); entries.set(name, items) }
      return {
        match: async (request: RequestInfo | URL) => items.get(key(request))?.clone(),
        put: async (request: RequestInfo | URL, response: Response) => { items.set(key(request), response.clone()) },
        delete: async (request: RequestInfo | URL) => items.delete(key(request)),
      }
    },
    delete: async (name: string) => entries.delete(name),
  } as unknown as CacheStorage
  return { storage, entries }
}

export function originLocks(): LockManager {
  const queues = new Map<string, Promise<unknown>>()
  const pending = new Map<string, number>()
  return {
    request: <T>(name: string, optionsOrCallback: LockOptions | ((lock: Lock | null) => T | PromiseLike<T>), suppliedCallback?: (lock: Lock | null) => T | PromiseLike<T>): Promise<T> => {
      const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : suppliedCallback!
      if (options.signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
      if (options.ifAvailable && pending.get(name)) return Promise.resolve(callback(null))
      pending.set(name, (pending.get(name) ?? 0) + 1)
      let started = false
      let removeAbort = () => {}
      const exchange = (queues.get(name) ?? Promise.resolve()).then(async () => {
        started = true
        removeAbort()
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        return callback({ name, mode: 'exclusive' } as Lock)
      }).finally(() => { pending.set(name, (pending.get(name) ?? 1) - 1); removeAbort() })
      queues.set(name, exchange.catch(() => undefined))
      if (!options.signal) return exchange
      const signal = options.signal
      const cancelled = new Promise<never>((_resolve, reject) => {
        const abort = () => { if (!started) reject(new DOMException('Aborted', 'AbortError')) }
        signal.addEventListener('abort', abort, { once: true })
        removeAbort = () => signal.removeEventListener('abort', abort)
      })
      return Promise.race([exchange, cancelled])
    },
  } as LockManager
}
