import { readFileSync } from 'node:fs'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { adminJournal } from './schema'

describe('additive administrative provenance storage', () => {
  it('only adds nullable provenance, retaining the full0021 snapshot and append-only contract', () => {
    const previous = JSON.parse(readFileSync(new URL('../../drizzle/meta/0021_snapshot.json', import.meta.url), 'utf8'))
    const current = JSON.parse(readFileSync(new URL('../../drizzle/meta/0022_snapshot.json', import.meta.url), 'utf8'))
    expect(current.prevId).toBe(previous.id)
    const tables = structuredClone(current.tables)
    expect(tables['public.admin_journal'].columns.via).toMatchObject({ type: 'text', notNull: false })
    delete tables['public.admin_journal'].columns.via
    expect(tables).toEqual(previous.tables)
    const sql = readFileSync(new URL('../../drizzle/0022_admin_journal_via.sql', import.meta.url), 'utf8')
    expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\s/im)
    const column = getTableConfig(adminJournal).columns.find(column => column.name === 'via')!
    expect(column.notNull).toBe(false)
  })
})
