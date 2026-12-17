import pg from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { TEST_DATABASE_URL } from '../test/test-db'
import { createDb, logPoolErrors } from './client'

describe.skipIf(!TEST_DATABASE_URL)('database pool', { timeout: 30_000 }, () => {
  it('survives Postgres dropping an idle connection and serves the next query', async () => {
    const { pool, close } = createDb(TEST_DATABASE_URL!, { max: 1 })
    const admin = new pg.Client({ connectionString: TEST_DATABASE_URL })
    await admin.connect()
    try {
      const error = vi.fn()
      logPoolErrors(pool, { error })
      const { rows } = await pool.query<{ pid: number }>('select pg_backend_pid() as pid')
      // The connection now idles in the pool; Postgres ends it as on a restart. Unheard, this error kills the process.
      await admin.query('select pg_terminate_backend($1)', [rows[0]!.pid])
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith({ err: expect.any(Error) }, 'database connection lost'))
      const again = await pool.query<{ one: number }>('select 1 as one')
      expect(again.rows[0]?.one).toBe(1)
    } finally {
      await close()
      await admin.end()
    }
  })
})
