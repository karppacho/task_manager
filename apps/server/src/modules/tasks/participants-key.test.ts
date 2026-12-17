import type { Task } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import { participantsKey } from './repository'

// Who sees which task depends on who takes part in the task, its parent and its subtasks (policy.ts canSee). The live events compare this
// key of a family before and after a change: a different key means tasks other than the changed one may have come into view or left it.
const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({ id, parentId: null, authorId: 'author', responsibleId: 'anna', coexecutorIds: [], observerIds: [], title: id, status: 'new', commentCount: 0, ...extra }) as Task

describe('the key of the participants of a family', () => {
  const family = [task('t1', { coexecutorIds: ['boris', 'clara'] }), task('t2', { parentId: 't1', responsibleId: 'boris' })]

  it('is the same however the tasks and the coexecutors are ordered', () => {
    const shuffled = [
      task('t2', { parentId: 't1', responsibleId: 'boris' }),
      task('t1', { coexecutorIds: ['clara', 'boris'] }),
    ]
    expect(participantsKey(shuffled)).toBe(participantsKey(family))
  })

  it('does not move with anything but the people: the title, the status, the counters, the dates', () => {
    const changed = [{ ...family[0]!, title: 'Другое', status: 'done', commentCount: 7, updatedAt: '2030-01-01T00:00:00.000Z' } as Task, family[1]!]
    expect(participantsKey(changed)).toBe(participantsKey(family))
  })

  it('moves with the responsible, a coexecutor, the author or the parent of any task', () => {
    const key = participantsKey(family)
    expect(participantsKey([{ ...family[0]!, responsibleId: 'dmitry' }, family[1]!])).not.toBe(key)
    expect(participantsKey([{ ...family[0]!, coexecutorIds: ['boris'] }, family[1]!])).not.toBe(key)
    expect(participantsKey([{ ...family[0]!, coexecutorIds: [] }, family[1]!])).not.toBe(key)
    expect(participantsKey([{ ...family[0]!, authorId: 'someone' }, family[1]!])).not.toBe(key)
    expect(participantsKey([{ ...family[0]!, observerIds: ['observer'] }, family[1]!])).not.toBe(key)
    expect(participantsKey([family[0]!, { ...family[1]!, responsibleId: 'anna' }])).not.toBe(key)
    expect(participantsKey([family[0]!, { ...family[1]!, parentId: null }])).not.toBe(key)
  })

  it('moves when the family has a task more or less', () => {
    const key = participantsKey(family)
    expect(participantsKey([...family, task('t3', { parentId: 't1' })])).not.toBe(key)
    expect(participantsKey([family[0]!])).not.toBe(key)
  })

  it('tells who does what: the same two people with their roles swapped are another key', () => {
    // canSee does not tell these apart, but the key may be as strict as it likes: a resync costs one reload.
    const a = [task('t1', { responsibleId: 'anna', coexecutorIds: ['boris'] })]
    const b = [task('t1', { responsibleId: 'boris', coexecutorIds: ['anna'] })]
    expect(participantsKey(a)).not.toBe(participantsKey(b))
  })
})
