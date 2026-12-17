import { gunzipSync, gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { formatBytes, formatMs, formatTable, gzipBytes, percentile, round, summarize } from './stats'

describe('percentile', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i + 1) // 1..20

  it('takes the nearest rank: p50 of 20 is the 10th, p95 the 19th, p100 the last', () => {
    expect(percentile(twenty, 50)).toBe(10)
    expect(percentile(twenty, 95)).toBe(19)
    expect(percentile(twenty, 100)).toBe(20)
  })

  it('does not depend on the order of the sample, and does not change it', () => {
    const shuffled = [7, 3, 20, 1, 12, 9, 15, 2, 18, 5, 11, 4, 19, 8, 14, 6, 17, 10, 13, 16]
    expect(percentile(shuffled, 95)).toBe(19)
    expect(shuffled[0]).toBe(7)
  })

  it('of one value is that value; of nothing is null; p0 is the smallest', () => {
    expect(percentile([42], 95)).toBe(42)
    expect(percentile([], 50)).toBeNull()
    expect(percentile([5, 1, 9], 0)).toBe(1)
  })

  it('of a short sample p95 is its largest', () => {
    expect(percentile([3, 1, 2], 95)).toBe(3)
    expect(percentile([120, 80, 95, 3000], 95)).toBe(3000)
  })
})

describe('summarize', () => {
  it('counts, averages and picks the quantiles', () => {
    expect(summarize([10, 20, 30, 40])).toEqual({ count: 4, min: 10, avg: 25, p50: 20, p95: 40, max: 40 })
  })

  it('rounds to a tenth', () => {
    expect(summarize([1, 2, 2]).avg).toBe(1.7)
  })

  it('keeps an empty sample valid for JSON: nulls, no NaN', () => {
    const empty = summarize([])
    expect(empty).toEqual({ count: 0, min: null, avg: null, p50: null, p95: null, max: null })
    expect(JSON.parse(JSON.stringify(empty))).toEqual(empty)
  })
})

describe('gzipBytes', () => {
  it('is the length of the gzip of the body', () => {
    const body = Buffer.from(JSON.stringify({ tasks: Array.from({ length: 200 }, (_, i) => ({ id: i, title: 'Подготовить отчёт' })) }))
    const size = gzipBytes(body)
    expect(size).toBe(gzipSync(body).length)
    expect(size).toBeLessThan(body.length / 4)
    expect(gunzipSync(gzipSync(body)).equals(body)).toBe(true)
  })
})

describe('formatting', () => {
  it('writes sizes in bytes, КБ and МБ (powers of 1024)', () => {
    expect(formatBytes(512)).toBe('512 Б')
    expect(formatBytes(359 * 1024)).toBe('359.0 КБ')
    expect(formatBytes(7.5 * 1024 * 1024)).toBe('7.50 МБ')
    expect(formatBytes(null)).toBe('—')
  })

  it('writes milliseconds with a decimal below 100, whole above', () => {
    expect(formatMs(93.46)).toBe('93.5')
    expect(formatMs(1432.7)).toBe('1433')
    expect(formatMs(null)).toBe('—')
    expect(round(1.25)).toBe(1.3)
  })

  it('lays a table out in columns: the first to the left, the rest to the right', () => {
    const table = formatTable(['Адрес', 'Запросов', 'p95'], [['GET /api/workspace', '12', '1433'], ['GET /api/chats/unread', '120', '8.1']])
    expect(table.split('\n')).toEqual([
      'Адрес                  Запросов   p95',
      '---------------------  --------  ----',
      'GET /api/workspace           12  1433',
      'GET /api/chats/unread       120   8.1',
    ])
  })
})
