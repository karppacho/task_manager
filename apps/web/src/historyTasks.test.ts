import { describe, expect, it, vi } from 'vitest'
import type { Task, TaskHistoryPage } from '@task-manager/shared/model'
import { matchingHistoryRows, readCompleteTaskHistory, standaloneTaskRows } from './historyTasks'

const task = (id: string, parentId: string | null = null) => ({ id, parentId } as Task)
const page = (tasks: Task[], matchingIds: string[], next: string | null = null): TaskHistoryPage => ({ tasks, matchingIds, next, complete: next === null })

describe('complete authorized task history', () => {
  it('reads every cursor, deduplicates family context and never treats context-only rows as matches', async () => {
    const read = vi.fn().mockResolvedValueOnce(page([task('parent'), task('child', 'parent'), task('sibling', 'parent')], ['child'], 'cursor-1'))
      .mockResolvedValueOnce(page([task('parent'), task('other'), task('child', 'parent')], ['other']))
    const result = await readCompleteTaskHistory({ dueFrom: '2023-06-01', dueTo: '2023-06-30' }, read, new AbortController().signal)
    expect(read.mock.calls[1]![0]).toMatchObject({ scope: 'all', before: 'cursor-1', dueFrom: '2023-06-01', dueTo: '2023-06-30' })
    expect(result.complete).toBe(true)
    expect(result.tasks).toHaveLength(4)
    expect(matchingHistoryRows(result).map(row => row.id)).toEqual(['child', 'other'])
  })
  it('nests matching children only after local scope/search filters, preserving orphan matches', () => {
    const rows = [task('parent'), task('child', 'parent'), task('observed', 'hidden')].map(task => ({ task }))
    expect(standaloneTaskRows(rows).map(row => row.task.id)).toEqual(['parent', 'observed'])
    expect(standaloneTaskRows(rows.filter(row => row.task.id !== 'parent')).map(row => row.task.id)).toEqual(['child', 'observed'])
  })
  it('propagates later-page failures and refuses repeated/invalid completeness cursors', async () => {
    const failure = new Error('visibility/network failure')
    const read = vi.fn().mockResolvedValueOnce(page([task('old')], ['old'], 'next')).mockRejectedValueOnce(failure)
    await expect(readCompleteTaskHistory({}, read, new AbortController().signal)).rejects.toBe(failure)
    const repeated = vi.fn().mockResolvedValue(page([task('old')], ['old'], 'same'))
    await expect(readCompleteTaskHistory({}, repeated, new AbortController().signal)).rejects.toThrow('полную историю')
    expect(repeated).toHaveBeenCalledTimes(2)
  })
  it('aborts in-flight requests and discards replies even when a reader ignores its signal', async () => {
    let answer!: (page: TaskHistoryPage) => void
    const read = vi.fn((_query, _signal) => new Promise<TaskHistoryPage>(resolve => { answer = resolve }))
    const controller = new AbortController()
    const pending = readCompleteTaskHistory({}, read, controller.signal)
    const observed = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    expect(read.mock.calls[0]![1].aborted).toBe(true)
    answer(page([task('stale')], ['stale']))
    await observed
  })
  it('rejects a boundary change between pages without returning a mixed result', async () => {
    let current = true
    const read = vi.fn(async () => { current = false; return page([task('stale')], ['stale'], 'next') })
    await expect(readCompleteTaskHistory({}, read, new AbortController().signal, () => current)).rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
  })
})
