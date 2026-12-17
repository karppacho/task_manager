import { expect, it } from 'vitest'
import { processMetrics, validMetrics } from './metrics'

it('records process-local phase windows; absent/nonfinite/overflow metrics cannot silently pass as zero coverage', async () => {
  const metrics = processMetrics(); metrics.mark('measure')
  await new Promise((resolve) => setTimeout(resolve, 30))
  const result = metrics.close()
  expect(validMetrics(result, ['measure'])).toBe(true)
  expect(validMetrics(result, ['run'])).toBe(false)
  expect(validMetrics({ ...result, overflow: true }, ['measure'])).toBe(false)
  expect(validMetrics(null, ['measure'])).toBe(false)
  const invalid = structuredClone(result); invalid.windows[0]!.delayMs.p95 = NaN
  expect(validMetrics(invalid, ['measure'])).toBe(false)
  expect(() => metrics.close()).toThrow('closed twice')
})
