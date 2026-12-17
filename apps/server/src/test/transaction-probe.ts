import type { Db } from '../db/client'

export function barrier() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

/** Only a failure bound; transaction/SQL completion determines the order. */
export async function reached(promise: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Expected SQL/rollback barrier was not reached')), 10_000)
    })])
  } finally { clearTimeout(timer) }
}

export function pgCode(error: unknown): string | undefined {
  const pg = error as { code?: string; cause?: { code?: string } }
  return pg.cause?.code ?? pg.code
}

/** Observe real query results and completed rollbacks without mocking database behavior.
 * Only the service receiving this proxy is paused; other services use the original DB.
 */
export function createDbProbe(db: Db, hooks: {
  beforeQuery?: (text: string) => void
  afterQuery?: (text: string) => Promise<void>
  afterRollback?: (error: unknown) => Promise<void>
}): Db {
  const original = db.transaction.bind(db)
  type Transaction = Parameters<Parameters<typeof original>[0]>[0]
  const transaction = async <T>(action: (tx: Transaction) => Promise<T>, config?: Parameters<typeof original>[1]): Promise<T> => {
    try {
      return await original(async (tx) => {
        const client = (tx as unknown as { session: { client: {
          query: (statement: string | { text: string }, values?: unknown[]) => Promise<unknown>
        } } }).session.client
        const originalQuery = client.query
        client.query = async (statement, values) => {
          const text = typeof statement === 'string' ? statement : statement.text
          hooks.beforeQuery?.(text)
          const result = await originalQuery.call(client, statement, values)
          await hooks.afterQuery?.(text)
          return result
        }
        try { return await action(tx) } finally { client.query = originalQuery }
      }, config)
    } catch (error) {
      // db.transaction rejects after the actual ROLLBACK has finished.
      await hooks.afterRollback?.(error)
      throw error
    }
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === 'transaction') return transaction
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
