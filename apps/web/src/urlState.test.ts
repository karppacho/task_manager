import { afterEach, describe, expect, it, vi } from 'vitest'
import { batchUrlWrites, readParam, writeParams } from './urlState'

function browserUrl() {
  const location = new URL('https://example.test/tasks?s=my#list')
  const state = { layer: 1 }
  const replaceState = vi.fn((_state: unknown, _title: string, address: string) => {
    location.href = new URL(address, location).href
  })
  vi.stubGlobal('window', { location, history: { state, replaceState } })
  return { location, state, replaceState }
}

afterEach(() => vi.unstubAllGlobals())

describe('committing task filters in one address change', () => {
  it('publishes nested writes together while synchronous readers see the selection being applied', () => {
    const { location, state, replaceState } = browserUrl()
    batchUrlWrites(() => {
      writeParams({ prio: 'low' })
      batchUrlWrites(() => writeParams({ taskDivisionScope: 'company', s: null }))
      expect(readParam('taskDivisionScope')).toBe('company')
      expect(location.search).toBe('?s=my')
    })
    expect(replaceState.mock.calls).toEqual([[state, '', '/tasks?prio=low&taskDivisionScope=company#list']])
    batchUrlWrites(() => writeParams({ prio: 'low' }))
    expect(replaceState).toHaveBeenCalledTimes(1)
    writeParams({ prio: null })
    expect(location.search).toBe('?taskDivisionScope=company')
  })

  it('discards a failed batch and keeps subsequent writes independent', () => {
    const { location, replaceState } = browserUrl()
    expect(() => batchUrlWrites(() => {
      writeParams({ prio: 'high' })
      throw new Error('interrupted')
    })).toThrow('interrupted')
    expect(replaceState).not.toHaveBeenCalled()
    expect(readParam('prio')).toBeNull()
    writeParams({ due: 'today' })
    expect(location.search).toBe('?s=my&due=today')
  })
})
