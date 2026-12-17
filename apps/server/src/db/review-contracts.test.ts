import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ENABLED_TASK_STATUSES, TASK_STATUSES } from '@task-manager/shared/model'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { taskAttention, taskObservers, taskStatusEnum } from './schema'

type Snapshot = {
  id: string
  prevId: string
  tables: Record<string, { columns: Record<string, unknown>; [key: string]: unknown }>
  enums: Record<string, { values: string[] }>
}
const snapshot = (name: string): Snapshot => JSON.parse(readFileSync(new URL(`../../drizzle/meta/${name}_snapshot.json`, import.meta.url), 'utf8'))

describe('additive review storage contract (offline)', () => {
  it('keeps the stored, readable and filterable status values aligned', () => {
    expect(taskStatusEnum.enumValues).toEqual(TASK_STATUSES)
    expect(ENABLED_TASK_STATUSES).toEqual(taskStatusEnum.enumValues)
  })

  it('preserves every pre-existing table, index and constraint, adding only the reserved storage', () => {
    const previous = snapshot('0018')
    const current = snapshot('0019')
    expect(current.prevId).toBe(previous.id)
    const tables = structuredClone(current.tables)
    delete tables['public.task_observers']
    delete tables['public.task_attention']
    const taskColumns = tables['public.tasks']!.columns
    delete taskColumns.require_result_comment
    delete taskColumns.result_comment
    delete taskColumns.last_submitted_at
    expect(tables).toEqual(previous.tables)
    expect(current.enums['public.task_status']!.values).toEqual(TASK_STATUSES)
    const enums = structuredClone(current.enums)
    enums['public.task_status'] = previous.enums['public.task_status']!
    expect(enums).toEqual(previous.enums)
  })

  it('stores observer and attention identity with cascading ownership rather than duplicated history', () => {
    for (const table of [taskObservers, taskAttention]) {
      const config = getTableConfig(table)
      expect(config.primaryKeys).toHaveLength(1)
      expect(config.foreignKeys).toHaveLength(2)
      expect(config.foreignKeys.every(key => key.onDelete === 'cascade')).toBe(true)
    }
    expect(getTableConfig(taskAttention).columns.map(column => column.name)).toEqual(['user_id', 'event_id', 'seen_at'])
  })

  it('does not rewrite tasks or backfill attention from historical events', () => {
    const migration = readFileSync(new URL('../../drizzle/0019_task_review_observers_attention.sql', import.meta.url), 'utf8')
    expect(migration).not.toMatch(/^\s*(?:INSERT|UPDATE|DELETE|DROP|TRUNCATE)\s/im)
    expect(migration).toContain('DEFAULT false NOT NULL')
    // The new enum member is not used in a constraint/index in the ALTER TYPE transaction.
    expect(migration.match(/'review'/g)).toHaveLength(1)
  })
})
