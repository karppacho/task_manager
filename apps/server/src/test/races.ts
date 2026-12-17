import pg from 'pg'
import type { TestDb } from './test-db'

// Tests of races on a real Postgres («Долг» 10): one transaction of the code under test is made to stand still at a known place by a
// lock that the test holds on a connection of its own, so the order of the two is fixed, not left to luck. The helpers use their own
// connections, outside the pool: the code under test keeps all of the pool's.

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function connection(testDb: TestDb): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: testDb.pool.options.connectionString })
  await client.connect()
  return client
}

export interface Gate {
  /** Lets go: commits the transaction that held the lock and closes its connection. Safe to call twice. */
  release: () => Promise<void>
}

/**
 * Opens a transaction of its own and takes the lock `lockSql` names (SELECT … FOR SHARE / FOR UPDATE on one row), keeping it until
 * released. A real transaction that needs a conflicting lock stands still there — the way to hold the code under test at a
 * place without changing it. Release in `finally`: a lock left behind would hold up the teardown of the database.
 */
export async function holdLock(testDb: TestDb, lockSql: string, params: unknown[] = []): Promise<Gate> {
  const client = await connection(testDb)
  try {
    await client.query('BEGIN')
    await client.query(lockSql, params)
  } catch (error) {
    await client.end()
    throw error
  }
  let released = false
  return {
    release: async () => {
      if (released) return
      released = true
      try {
        await client.query('COMMIT')
      } finally {
        await client.end()
      }
    },
  }
}

/** Waits until `count` backends of this database are waiting for a lock: the proof that the code under test stands where the test wants it. */
export async function waitForLockWaiters(testDb: TestDb, count: number, timeoutMs = 10_000): Promise<void> {
  const client = await connection(testDb)
  try {
    const deadline = Date.now() + timeoutMs
    let waiting = 0
    for (;;) {
      const { rows } = await client.query<{ n: number }>(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      )
      waiting = rows[0]!.n
      if (waiting >= count) return
      if (Date.now() > deadline) throw new Error(`expected ${count} backends waiting for a lock, ${waiting} do`)
      await sleep(20)
    }
  } finally {
    await client.end()
  }
}

/**
 * The same promise, marked as handled: a request started behind a lock may fail while the test is still waiting for something else,
 * and an unobserved rejection would be reported as an error of the run. The caller still sees the rejection when it awaits.
 */
export function observed<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {})
  return promise
}

/** True when the promise has not settled `ms` later: whatever it waits for is held. A rejection later is still the caller's to see. */
export async function stillWaiting(promise: Promise<unknown>, ms = 300): Promise<boolean> {
  let settled = false
  const mark = () => {
    settled = true
  }
  promise.then(mark, mark)
  await sleep(ms)
  return !settled
}
