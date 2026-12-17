import { describe, expect, it } from 'vitest'
import { employeeTarget } from '../people/employeeNavigation'
import { employeeAddress, initialEmployeeFrames, readEmployeeAddress } from './employeeAddress'

describe('employee navigation address and reload', () => {
  it('round trips a filtered profile independently of the source task filters', () => {
    const target = employeeTarget('employee-id', { tab: 'profile', state: 'review', category: 'common' })
    const params = new URLSearchParams({ s: 'tasks', q: 'source', ...Object.fromEntries(Object.entries(employeeAddress(target, 'employee query')).filter((entry): entry is [string, string] => entry[1] !== null)) })
    expect(readEmployeeAddress(params)).toEqual(target)
    expect(params.get('q')).toBe('source')
    expect(params.get('employeeQ')).toBe('employee query')
  })
  it('normalizes malformed enum values without expanding permissions', () => {
    expect(readEmployeeAddress(new URLSearchParams('employee=a&employeeTab=admin&employeeState=secret&employeeCategory=observer'))).toEqual(employeeTarget('a'))
    expect(readEmployeeAddress(new URLSearchParams('employeeTab=profile'))).toBeNull()
  })
  it('reloads a task over an employee with a separate employee return step', () => {
    const employee = employeeTarget('person', { state: 'done', category: 'assigned' })
    const frames = initialEmployeeFrames({ taskId: 'task', employee, query: 'search', scroll: 900 })
    expect(frames).toEqual([
      { taskId: null, employee: null, query: '', scroll: 0 },
      { taskId: null, employee, query: 'search', scroll: 0 },
    ])
    expect(initialEmployeeFrames({ taskId: null, employee, query: '', scroll: 0 })).toHaveLength(1)
    expect(initialEmployeeFrames({ taskId: 'task', employee: null, query: '', scroll: 0 })).toHaveLength(1)
    expect(initialEmployeeFrames({ taskId: null, employee: null, query: '', scroll: 0 })).toEqual([])
  })
})
