import { describe, expect, it } from 'vitest'
import { DiagnosticsLimit } from './limit'

describe('diagnostics traffic and memory limits', () => {
  it('allows a burst of three, then one packet every thirty seconds per actor', () => {
    let at = 0
    const limit = new DiagnosticsLimit(() => at)
    expect([limit.take('a'), limit.take('a'), limit.take('a'), limit.take('a')]).toEqual([true, true, true, false])
    expect(limit.take('b')).toBe(true)
    at = 29_999; expect(limit.take('a')).toBe(false)
    at = 30_000; expect(limit.take('a')).toBe(true)
    expect(limit.take('a')).toBe(false)
  })
  it('caps total traffic even when every call has a different valid actor', () => {
    const limit = new DiagnosticsLimit(() => 0)
    expect(Array.from({ length: 31 }, (_, i) => limit.take(String(i))).filter(Boolean)).toHaveLength(30)
  })
  it('never grows past its actor budget; idle actors expire and hot actors cannot evict a limiter', () => {
    let at = 0
    const limit = new DiagnosticsLimit(() => at, 2)
    limit.take('a'); limit.take('b')
    for (let i = 0; i < 100; i++) expect(limit.take(`new-${i}`)).toBe(false)
    expect(limit.size).toBe(2)
    at = 300_001
    expect(limit.take('new')).toBe(true)
    expect(limit.size).toBe(1)
  })
})
