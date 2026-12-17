import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { webSessionTokens } from './schema'

describe('additive web refresh storage', () => {
  it('preserves every existing table/index/constraint and does not backfill or extend legacy sessions', () => {
    const previous = JSON.parse(readFileSync(new URL('../../drizzle/meta/0020_snapshot.json', import.meta.url), 'utf8'))
    const current = JSON.parse(readFileSync(new URL('../../drizzle/meta/0021_snapshot.json', import.meta.url), 'utf8'))
    expect(current.prevId).toBe(previous.id)
    const tables = structuredClone(current.tables)
    expect(tables['public.sessions'].columns.refresh_started_at).toMatchObject({ notNull: false })
    delete tables['public.sessions'].columns.refresh_started_at
    delete tables['public.web_session_tokens']
    expect(tables).toEqual(previous.tables)
    expect(current.enums).toEqual(previous.enums)
    const sql = readFileSync(new URL('../../drizzle/0021_web_session_refresh.sql', import.meta.url), 'utf8')
    expect(sql).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE)\s/im)
    expect(sql).toContain('ON DELETE cascade')
    expect(sql).toContain('WHERE "used_at" IS NULL')
    expect(sql).toContain("interval '15 minutes'")
  })

  it('allows one current generation per family and stores hashes rather than plaintext credentials', () => {
    const config = getTableConfig(webSessionTokens)
    expect(config.foreignKeys).toHaveLength(1)
    expect(config.foreignKeys[0]!.onDelete).toBe('cascade')
    expect(config.columns.map(column => column.name)).toEqual(['id', 'session_id', 'generation', 'refresh_token_hash', 'access_token_hash', 'access_expires_at', 'created_at', 'used_at'])
    expect(config.indexes.map(index => index.config.name)).toEqual(['web_session_tokens_generation_idx', 'web_session_tokens_current_idx'])
    expect(config.checks).toHaveLength(5)
  })
})
