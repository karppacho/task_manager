import { categoryOf, context, ServerObservations } from './trace'

// Own pool only. No global pg prototype patch. Deliberately not async: preserve sync return/throw.
type Callable = (...args: any[]) => any
type QueryClient = { query: Callable }
type Pool = { connect: Callable }
export function observePool(pool: Pool, observations: ServerObservations): () => void {
  const originalConnect = pool.connect
  const clients = new Map<QueryClient, { original: Callable; wrapped: Callable }>()
  let pendingQueries = 0
  let pendingAcquires = 0
  const safe = (work: () => void) => observations.safe(work)
  function instrument(client: QueryClient) {
    if (!client || typeof client.query !== 'function') { observations.fail('missing-query-client'); return }
    if (clients.has(client)) return
    const original = client.query
    client.query = function (this: unknown, ...args: any[]) {
      const store = context.getStore()
      const started = observations.now()
      const category = categoryOf(args[0])
      // Custom Query/submit objects are forwarded with their return/error semantics intact, but not claimed as covered.
      if (!category || (args[0] && typeof args[0] === 'object' && typeof args[0].submit === 'function')) {
        observations.fail('unsupported-query-shape'); return original.apply(this, args)
      }
      let done = false
      pendingQueries++
      const finish = (failed: boolean, result?: { rowCount?: unknown }) => {
        if (!done) { done = true; pendingQueries--; safe(() => observations.query(store, category, started, failed,
          Number.isSafeInteger(result?.rowCount) && Number(result?.rowCount) >= 0 ? Number(result?.rowCount) : null)) }
      }
      const callback = args.at(-1)
      if (typeof callback === 'function') {
        args[args.length - 1] = function (this: unknown, ...reply: any[]) {
          finish(Boolean(reply[0]), reply[1]); return context.run(store, () => callback.apply(this, reply))
        }
      }
      try {
        const result = original.apply(this, args)
        if (typeof callback !== 'function') {
          if (!result || typeof result.then !== 'function') observations.fail('unsupported-query-result')
          else void result.then((value: { rowCount?: unknown }) => finish(false, value), () => finish(true)) // callbacks cannot throw; derivative is observed/non-rejecting
        }
        return result
      } catch (error) { finish(true); throw error }
    }
    clients.set(client, { original, wrapped: client.query })
  }
  pool.connect = function (this: unknown, ...args: any[]) {
    const store = context.getStore()
    const started = observations.now()
    let done = false
    pendingAcquires++
    const finish = (client: QueryClient | undefined, failed: boolean) => {
      if (done) return
      done = true; pendingAcquires--
      safe(() => { observations.acquire(store, started, failed); if (client) instrument(client) })
    }
    const callback = args.at(-1)
    if (typeof callback === 'function') args[args.length - 1] = function (this: unknown, ...reply: any[]) {
      finish(reply[1], Boolean(reply[0])); return context.run(store, () => callback.apply(this, reply))
    }
    try {
      const result = originalConnect.apply(this, args)
      if (typeof callback !== 'function') {
        if (!result || typeof result.then !== 'function') observations.fail('unsupported-connect-result')
        else void result.then((client: QueryClient) => finish(client, false), () => finish(undefined, true))
      }
      return result
    } catch (error) { finish(undefined, true); throw error }
  }
  const wrappedConnect = pool.connect
  return () => {
    if (pendingQueries || pendingAcquires) observations.fail('pending-pg-observations')
    if (pool.connect !== wrappedConnect) observations.fail('pool-wrapper-replaced')
    else pool.connect = originalConnect
    for (const [client, entry] of clients) {
      if (client.query === entry.wrapped) client.query = entry.original
      else observations.fail('query-wrapper-replaced')
    }
  }
}
