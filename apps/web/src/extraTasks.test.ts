import { describe, expect, it, vi } from 'vitest'
import type { Task } from '@task-manager/shared/model'
import { ApiRequestError, ServerUnavailableError } from './api/http'
import { dropTasks, ensureTask, mergeTasks, openResult } from './extraTasks'

// Only what these functions look at: the id and the parent.
const task = (id: string, parentId: string | null = null) => ({ id, parentId }) as Task

describe('the extra tasks («Долг» 16)', () => {
  it('adds and replaces tasks, and keeps the same map when nothing comes', () => {
    const empty = new Map<string, Task>()
    expect(mergeTasks(empty, [])).toBe(empty)
    const one = mergeTasks(empty, [task('a')])
    expect([...one.keys()]).toEqual(['a'])
    expect(empty.size).toBe(0)
    const newer = { ...task('a'), title: 'новее' } as Task
    expect(mergeTasks(one, [newer]).get('a')).toBe(newer)
  })

  it('drops tasks, and keeps the same map when none of them is there', () => {
    const two = mergeTasks(new Map(), [task('a'), task('b')])
    expect(dropTasks(two, ['zzz'])).toBe(two)
    expect([...dropTasks(two, ['a']).keys()]).toEqual(['b'])
  })

  it('gives a known task without asking the server', async () => {
    const known = task('a')
    const load = vi.fn()
    const keep = vi.fn()
    expect(await ensureTask('a', (id) => (id === 'a' ? known : undefined), load, keep)).toBe(known)
    expect(load).not.toHaveBeenCalled()
    expect(keep).not.toHaveBeenCalled()
  })

  it('loads an unknown one with its family and keeps them all', async () => {
    const family = [task('p'), task('s', 'p'), task('s2', 'p')]
    const load = vi.fn(async () => ({ tasks: family }))
    const keep = vi.fn()
    expect(await ensureTask('s', () => undefined, load, keep)).toBe(family[1])
    expect(load).toHaveBeenCalledWith(['s'])
    expect(keep).toHaveBeenCalledWith(family)
  })

  it('answers null when the server does not give it — deleted or not visible', async () => {
    const keep = vi.fn()
    expect(await ensureTask('gone', () => undefined, async () => ({ tasks: [] }), keep)).toBeNull()
    expect(keep).not.toHaveBeenCalled()
  })
})

describe('opening a task by its id (a link, a notification, the address)', () => {
  const ID = '0b6c1f3a-5d2e-4f6b-9a7c-1e2d3c4b5a69'

  it('finds an old task the list has not got: asks for it once, keeps it with its family', async () => {
    const family = [task(ID), task('00000000-0000-4000-8000-000000000001', ID)]
    const load = vi.fn(async () => ({ tasks: family }))
    const keep = vi.fn()
    expect(await openResult(ID, (id) => ensureTask(id, () => undefined, load, keep))).toBe('found')
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith([ID])
    expect(keep).toHaveBeenCalledWith(family)
  })

  it('opens a task the list has without a question', async () => {
    const load = vi.fn()
    expect(await openResult(ID, (id) => ensureTask(id, () => task(ID), load, vi.fn()))).toBe('found')
    expect(load).not.toHaveBeenCalled()
  })

  it('says «missing» when the server has no such task for this person — deleted, or not one they see', async () => {
    const keep = vi.fn()
    expect(await openResult(ID, (id) => ensureTask(id, () => undefined, async () => ({ tasks: [] }), keep))).toBe('missing')
    expect(keep).not.toHaveBeenCalled()
    // A 404 from the server says the same.
    const notFound = new ApiRequestError(404, { error: 'not_found' })
    expect(await openResult(ID, async () => Promise.reject(notFound))).toBe('missing')
  })

  it('does not ask for what is no id: a hand-edited address', async () => {
    const ensure = vi.fn()
    for (const junk of ['', 'abc', '../etc', "1; drop table tasks", ID.slice(1)]) expect(await openResult(junk, ensure)).toBe('missing')
    expect(ensure).not.toHaveBeenCalled()
  })

  it('says «failed» when the question did not get through, and not «missing»: the task may be there', async () => {
    expect(await openResult(ID, async () => Promise.reject(new TypeError('Failed to fetch')))).toBe('failed')
    expect(await openResult(ID, async () => Promise.reject(new ServerUnavailableError(502)))).toBe('failed')
    expect(await openResult(ID, async () => Promise.reject(new ApiRequestError(500, { error: 'internal' })))).toBe('failed')
  })
})
