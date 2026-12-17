import { describe, expect, it } from 'vitest'
import { TaskAttentionPageQuery } from './task-attention'

describe('task attention cursor contract', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000'
  it('preserves all six microsecond digits and accepts bounded pages', () => {
    const before = `2026-11-10T12:34:56.123456Z|${id}`
    expect(TaskAttentionPageQuery.parse({ before, limit: '1000' })).toEqual({ before, limit: 1000 })
  })
  it.each([
    { before: `2026-02-30T12:34:56.123456Z|${id}` },
    { before: `2026-11-10T12:34:56.123Z|${id}` },
    { before: `2026-11-10T12:34:56.123456Z|${id}|extra` },
    { before: 'not-a-cursor' }, { limit: 0 }, { limit: 1001 }, { taskId: id }, { all: true },
  ])('rejects invalid or implicit acknowledgement input (%j)', (query) => {
    expect(TaskAttentionPageQuery.safeParse(query).success).toBe(false)
  })
})
