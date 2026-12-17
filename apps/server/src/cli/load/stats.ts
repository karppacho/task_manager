// Numbers and tables of the load reports. Pure.
import { gzipSync } from 'node:zlib'

/** The value below which `p` percent of the sample falls (nearest rank: p95 of 20 is the 19th); null for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.ceil((p / 100) * sorted.length)
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!
}

export const round = (value: number, digits = 1): number => {
  const k = 10 ** digits
  return Math.round(value * k) / k
}

export interface Summary {
  count: number
  min: number | null
  avg: number | null
  p50: number | null
  p95: number | null
  max: number | null
}

/** Count, min, mean, median, p95 and max of a sample (milliseconds or bytes); empty fields are null so the JSON stays valid. */
export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) return { count: 0, min: null, avg: null, p50: null, p95: null, max: null }
  const sum = values.reduce((total, value) => total + value, 0)
  return {
    count: values.length,
    min: round(Math.min(...values)),
    avg: round(sum / values.length),
    p50: round(percentile(values, 50)!),
    p95: round(percentile(values, 95)!),
    max: round(Math.max(...values)),
  }
}

/** Size of a body as a gzip would send it (level 6, the zlib default; the server itself does not compress). */
export const gzipBytes = (body: Uint8Array): number => gzipSync(body).length

/** «359.4 КБ», «7.2 МБ», «512 Б» — powers of 1024, as the earlier measurements of the plan. */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / 1024 / 1024).toFixed(2)} МБ`
}

export const formatMs = (ms: number | null): string => (ms === null ? '—' : ms >= 100 ? String(Math.round(ms)) : ms.toFixed(1))

/** A text table: the header, a rule, the rows; `align` is 'l' or 'r' per column (the first column is left by default). */
export function formatTable(header: readonly string[], rows: readonly (readonly string[])[], align: readonly ('l' | 'r')[] = []): string {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => (row[column] ?? '').length)))
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) => {
        const width = widths[column]!
        return (align[column] ?? (column === 0 ? 'l' : 'r')) === 'l' ? cell.padEnd(width) : cell.padStart(width)
      })
      .join('  ')
      .trimEnd()
  return [line(header), widths.map((width) => '-'.repeat(width)).join('  '), ...rows.map(line)].join('\n')
}
