import { describe, expect, it } from 'vitest'
import { checkTransition } from './policy'
import { CreateTaskInput, NewSubtaskInput, TransitionInput, UpdateTaskInput } from './schemas'
import { author, coexecutor, makeTask, responsible } from './testing'

describe('required completion results', () => {
  const task = makeTask({ requireResultComment: true })

  it.each([undefined, '', '   ', '123456789', '  123456789  '])('rejects an empty or short new result (%s)', (resultComment) => {
    expect(checkTransition(responsible, task, 'done', { resultComment })).toEqual({ ok: false, code: 'result_required' })
  })

  it('requires the current result, preserving permission and document checks', () => {
    expect(checkTransition(responsible, task, 'done', { resultComment: '  1234567890  ' })).toEqual({ ok: true })
    expect(checkTransition(coexecutor, task, 'done', { resultComment: '1234567890' })).toEqual({ ok: false, code: 'forbidden' })
    expect(checkTransition(responsible, { ...task, requiresDocument: true }, 'done', { resultComment: '1234567890' }))
      .toEqual({ ok: false, code: 'document_required' })
    expect(checkTransition(responsible, { ...task, resultComment: 'An earlier result' }, 'done')).toEqual({ ok: false, code: 'result_required' })
  })

  it('does not apply result requirements to cancellation or legacy tasks', () => {
    expect(checkTransition(author, task, 'done', { cancelled: true, comment: 'No longer needed' })).toEqual({ ok: true })
    expect(checkTransition(responsible, makeTask(), 'done')).toEqual({ ok: true })
  })

  it('requires children to finish independently of the parent result and bulk flag', () => {
    const child = makeTask({ id: 'child', parentId: task.id, requireResultComment: true, resultComment: 'An earlier child result' })
    expect(checkTransition(responsible, child, 'done')).toEqual({ ok: false, code: 'result_required' })
    for (const status of ['new', 'in_progress', 'review'] as const) {
      for (const withSubtasks of [false, true]) {
        expect(checkTransition(responsible, task, 'done', {
          resultComment: 'Parent result', subtasks: [{ ...child, status }], withSubtasks,
        })).toEqual({ ok: false, code: 'subtasks_open' })
      }
    }
    for (const cancelled of [false, true]) {
      expect(checkTransition(responsible, task, 'done', {
        resultComment: 'Parent result', subtasks: [{ ...child, status: 'done', cancelled }], withSubtasks: true,
      })).toEqual({ ok: true })
    }
    expect(checkTransition(author, task, 'done', {
      resultComment: 'Parent result', subtasks: [{ ...child, status: 'done' }], withSubtasks: true,
    })).toEqual({ ok: false, code: 'forbidden' })
  })

  it('accepts the flag in ordinary and batch creation and patch, but writes results only through completion', () => {
    const base = { title: 'Task', responsibleId: 'resp', dueDate: '2026-11-10' }
    expect(CreateTaskInput.parse(base).requireResultComment).toBeUndefined()
    expect(CreateTaskInput.parse({ ...base, requireResultComment: true }).requireResultComment).toBe(true)
    expect(NewSubtaskInput.parse({ ...base, requireResultComment: true }).requireResultComment).toBe(true)
    expect(UpdateTaskInput.parse({ requireResultComment: false, resultComment: 'Cannot patch a result' })).toEqual({ requireResultComment: false })
    expect(TransitionInput.parse({ to: 'done', resultComment: '  A result  ' }).resultComment).toBe('A result')
    expect(TransitionInput.safeParse({ to: 'done', resultComment: 'x'.repeat(10001) }).success).toBe(false)
  })
})
