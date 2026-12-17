import { describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { EventEmitter } from 'node:events'
import { observePool } from './pg'
import { categoryOf, context, ServerObservations, type Context } from './trace'

const nonce = 'a'.repeat(32)
const store = (n: number): Context => ({ trace: { id: `${nonce}:startup:${n}`, phase: 'startup', endpoint: 'GET /api/workspace', raw: performance.now(), queries: [], acquires: [] } })

describe('own PG observer API controls without a database', () => {
  it('categorizes the actual unconditional notification Telegram-link lookup without retaining text or parameters', () => {
    expect(categoryOf({ text: 'select "user_id", "chat_id" from "telegram_links" where "telegram_links"."user_id" in ($1, $2)', values: ['SECRET'] })).toBe('notifications')
  })
  it('separates actual standalone workspace grouped counters from joined unread SQL, counting each statement once', () => {
    for (const [table, field] of [['tasks', 'parent_id'], ['checklist_items', 'task_id'], ['attachments', 'task_id'], ['messages', 'task_id']]) {
      expect(categoryOf({ text: `select "${field}", count(*) from "${table}" where "${table}"."${field}" in ($1) group by "${table}"."${field}"`, values: ['SECRET'] })).toBe('counters')
    }
    expect(categoryOf('select "messages"."task_id", count(*) from "messages" left join "chat_reads" on true where true group by "messages"."task_id"')).toBe('unread')
    expect(categoryOf('select * from "tasks" where true')).toBe('tasks')
  })
  it('preserves Promise identity/value/rejection, counts pool.query only once, and reuses a client through a transaction', async () => {
    const client = Object.assign(new EventEmitter(), { query: vi.fn(), release: vi.fn() })
    const result = { rowCount: 3, rows: [{ sentinel: 'never-record-rows' }] }
    let nativeQueryPromise: Promise<typeof result> | undefined
    client.query.mockImplementation((...args: any[]) => { const cb = args.at(-1); if (typeof cb === 'function') { queueMicrotask(() => cb(null, result)); return undefined } return nativeQueryPromise = Promise.resolve(result) })
    const pool = new pg.Pool()
    let connected: Promise<any> | undefined
    pool.connect = function (...args: any[]): any {
      if (typeof args[0] === 'function') { setTimeout(() => args[0](null, client, client.release), 2); return undefined }
      return connected = new Promise((resolve) => setTimeout(() => resolve(client), 2))
    }
    const originalQuery = client.query
    const obs = new ServerObservations(nonce)
    const close = observePool(pool, obs)
    const a = store(1); obs.add(a.trace)
    await context.run(a, async () => {
      const pending = pool.connect()
      expect(pending).toBe(connected)
      const acquired: any = await pending
      const query = acquired.query('BEGIN'); expect(query).toBe(nativeQueryPromise); expect(await query).toBe(result)
      const config = { text: 'select * from tasks', rowMode: 'array', types: { sentinel: true } }
      expect(await acquired.query(config)).toBe(result)
      expect(originalQuery.mock.calls.at(-1)![0]).toBe(config)
      expect(await acquired.query('COMMIT')).toBe(result)
      acquired.release()
      expect(await pool.query('select * from users')).toBe(result)
    })
    expect(a.trace.acquires).toHaveLength(2)
    expect(a.trace.acquires[0]!.end).toBeGreaterThan(a.trace.acquires[0]!.start)
    expect(a.trace.queries.map((q) => q.category)).toEqual(['transaction', 'tasks', 'transaction', 'directory'])
    expect(a.trace.queries.every((q) => q.rowCount === 3)).toBe(true)
    expect(client.release).toHaveBeenCalledTimes(2)
    expect(obs.failures.size).toBe(0)
    expect(JSON.stringify(obs.report())).not.toContain('never-record-rows')
    close(); expect(client.query).toBe(originalQuery); await pool.end()
  })

  it('restores captured contexts on callback reuse/concurrency and preserves callback this/args/return/release identity', () => {
    const callbacks: ((...args: any[]) => any)[] = []
    const queryCallbacks: ((...args: any[]) => any)[] = []
    const client = { query: (...args: any[]) => { queryCallbacks.push(args.at(-1)); return 'native-query-return' } }
    const pool = { connect: (cb: (...args: any[]) => any) => { callbacks.push(cb); return 'native-connect-return' } }
    const obs = new ServerObservations(nonce); const close = observePool(pool, obs)
    const a = store(1); const b = store(2); const release = () => {}; const receiver = {}
    const seen: unknown[] = []
    for (const current of [a, b]) context.run(current, () => {
      expect(pool.connect(function (this: unknown, error: unknown, value: typeof client, releaseValue: typeof release) {
        expect(this).toBe(receiver); expect(error).toBeNull(); expect(releaseValue).toBe(release)
        seen.push(context.getStore())
        expect(value.query('select * from tasks', function (this: unknown, ...reply: unknown[]) {
          seen.push(context.getStore()); expect(this).toBe(receiver); expect(reply).toEqual([null, { rowCount: 7 }]); return 'callback-return'
        })).toBe('native-query-return')
        return 'connect-callback-return'
      })).toBe('native-connect-return')
    })
    // Deliberately execute both callbacks in a third/ambient context, like reused pg socket callbacks.
    expect(context.run(undefined, () => callbacks[1]!.call(receiver, null, client, release))).toBe('connect-callback-return')
    expect(context.run(b, () => callbacks[0]!.call(receiver, null, client, release))).toBe('connect-callback-return')
    expect(context.run(a, () => queryCallbacks[0]!.call(receiver, null, { rowCount: 7 }))).toBe('callback-return')
    expect(context.run(b, () => queryCallbacks[1]!.call(receiver, null, { rowCount: 7 }))).toBe('callback-return')
    expect(seen).toEqual([b, a, b, a]); expect(a.trace.queries).toHaveLength(1); expect(b.trace.queries).toHaveLength(1)
    expect(context.getStore()).toBeUndefined(); close()
  })

  it('preserves synchronous throws, Promise errors and custom Query return identity; unsupported coverage is explicit', async () => {
    const error = new Error('SECRET SQL BODY')
    const custom = { submit() {} }
    const returned = {}
    let mode: 'sync' | 'reject' | 'custom' = 'sync'
    const client = { query: (..._args: any[]): any => { if (mode === 'sync') throw error; if (mode === 'custom') return returned; return Promise.reject(error) } }
    const pool = { connect: () => Promise.resolve(client) }
    const obs = new ServerObservations(nonce); const close = observePool(pool, obs); const a = store(1); obs.add(a.trace)
    await context.run(a, async () => {
      await pool.connect()
      expect(() => client.query('select * from tasks')).toThrow(error)
      mode = 'reject'; await expect(client.query('select * from tasks')).rejects.toBe(error)
      mode = 'custom'; expect(client.query(custom)).toBe(returned)
    })
    expect(a.trace.queries).toHaveLength(2); expect(a.trace.queries.every((q) => q.failed)).toBe(true)
    expect(obs.failures.has('unsupported-query-shape')).toBe(true)
    expect(JSON.stringify(obs.report())).not.toContain('SECRET'); close()
  })

  it('cannot replace an application result when observation itself throws, and records acquire errors without hiding them', async () => {
    const error = new Error('acquire')
    const client = { query: (..._args: any[]) => Promise.resolve({ rowCount: 0 }) }
    let reject = false
    const pool = { connect: () => reject ? Promise.reject(error) : Promise.resolve(client) }
    const obs = new ServerObservations(nonce); const close = observePool(pool, obs)
    obs.query = () => { throw new Error('observer') }
    expect(await (await pool.connect()).query('select * from tasks')).toEqual({ rowCount: 0 })
    expect(obs.failures.has('observer-internal')).toBe(true)
    reject = true; await expect(pool.connect()).rejects.toBe(error)
    close()
  })

  it('preserves callback error identity/this and synchronous callback-mode return without exposing driver messages', () => {
    const error = new Error('SECRET callback SQL/parameters')
    let queryCallback: (...args: any[]) => unknown = () => {}
    let acquireCallback: (...args: any[]) => unknown = () => {}
    const receiver = {}
    const client = { query: (...args: any[]) => { queryCallback = args.at(-1); return undefined } }
    const pool = { connect: (cb: (...args: any[]) => unknown) => { acquireCallback = cb; return undefined } }
    const obs = new ServerObservations(nonce); const a = store(1); obs.add(a.trace); const close = observePool(pool, obs)
    context.run(a, () => expect(pool.connect(function (this: unknown, err: unknown, value: typeof client) {
      expect(err).toBeNull(); expect(this).toBe(receiver)
      expect(value.query('select * from tasks', function (this: unknown, e: unknown) { expect(e).toBe(error); expect(this).toBe(receiver); expect(context.getStore()).toBe(a); return 8 })).toBeUndefined()
      return 7
    })).toBeUndefined())
    expect(acquireCallback.call(receiver, null, client)).toBe(7)
    expect(queryCallback.call(receiver, error)).toBe(8)
    context.run(a, () => pool.connect(function (this: unknown, err: unknown) { expect(err).toBe(error); expect(this).toBe(receiver); return 9 }))
    expect(acquireCallback.call(receiver, error)).toBe(9)
    expect(a.trace.queries[0]!.failed).toBe(true); expect(a.trace.acquires[1]!.failed).toBe(true)
    expect(JSON.stringify(obs.report())).not.toContain('SECRET'); close()
  })
  it('does not overwrite a later client query or pool connect wrapper at cleanup', async () => {
    const client = { query: (..._args: any[]) => Promise.resolve({ rowCount: 0 }) }
    const pool = { connect: () => Promise.resolve(client) }
    const obs = new ServerObservations(nonce); const close = observePool(pool, obs)
    await pool.connect()
    const laterQuery = () => Promise.resolve({ rowCount: 1 }); const laterConnect = () => Promise.resolve(client)
    client.query = laterQuery; pool.connect = laterConnect
    close()
    expect(client.query).toBe(laterQuery); expect(pool.connect).toBe(laterConnect)
    expect([...obs.failures]).toEqual(['pool-wrapper-replaced', 'query-wrapper-replaced'])
  })
})
