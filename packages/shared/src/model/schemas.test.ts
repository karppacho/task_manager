import { describe, expect, it } from 'vitest'
import {
  CreateTaskInput,
  MAX_CHECKLIST_ITEMS,
  MAX_SUBTASKS_AT_CREATE,
  DueChangeRequestInput,
  NewSubtaskInput,
  TransitionInput,
  UpdateTaskInput,
} from './schemas'

const base = { title: 'Сверить акты', responsibleId: 'u1', dueDate: '2026-11-10' }
const sub = { title: 'Собрать цифры', responsibleId: 'u2', dueDate: '2026-11-09' }

describe('CreateTaskInput', () => {
  it('fills defaults', () => {
    expect(CreateTaskInput.parse(base)).toEqual({
      ...base,
      description: '',
      coexecutorIds: [],
      priority: 'medium',
      requiresDocument: false,
    })
  })

  it('keeps optional fields', () => {
    const input = { ...base, dueTime: '09:30', startDate: '2026-11-01', parentId: 'p1', priority: 'hot' }
    expect(CreateTaskInput.parse(input)).toMatchObject(input)
  })

  it.each([
    ['empty title', { ...base, title: '' }],
    ['blank title', { ...base, title: '   ' }],
    ['long title', { ...base, title: 'x'.repeat(201) }],
    ['long description', { ...base, description: 'x'.repeat(10001) }],
    ['no responsible', { ...base, responsibleId: '' }],
    ['date format', { ...base, dueDate: '10.11.2026' }],
    ['impossible date', { ...base, dueDate: '2026-02-30' }],
    ['time 24:00', { ...base, dueTime: '24:00' }],
    ['time without minutes', { ...base, dueTime: '9' }],
    ['unknown priority', { ...base, priority: 'urgent' }],
    ['no due date', { title: 'x', responsibleId: 'u1' }],
    ['empty checklist item', { ...base, checklist: ['ok', ''] }],
    ['blank checklist item', { ...base, checklist: ['   '] }],
    ['long checklist item', { ...base, checklist: ['x'.repeat(501)] }],
    ['too many checklist items', { ...base, checklist: Array.from({ length: MAX_CHECKLIST_ITEMS + 1 }, (_, i) => `п${i}`) }],
  ])('rejects %s', (_, input) => {
    expect(CreateTaskInput.safeParse(input).success).toBe(false)
  })

  it('trims checklist items and accepts the limits', () => {
    expect(CreateTaskInput.parse({ ...base, checklist: ['  Купить '] }).checklist).toEqual(['Купить'])
    expect(CreateTaskInput.parse({ ...base, checklist: [] }).checklist).toEqual([])
    const edge = Array.from({ length: MAX_CHECKLIST_ITEMS }, () => 'x'.repeat(500))
    expect(CreateTaskInput.safeParse({ ...base, checklist: edge }).success).toBe(true)
  })

  it('accepts a 200-char title and a leap day', () => {
    expect(CreateTaskInput.safeParse({ ...base, title: 'x'.repeat(200), dueDate: '2028-02-29' }).success).toBe(true)
  })
})

describe('CreateTaskInput.subtasks', () => {
  it('adds nothing when absent', () => {
    expect('subtasks' in CreateTaskInput.parse(base)).toBe(false)
  })

  it('accepts subtasks with their own responsible, due date, time and checklist, and trims the texts', () => {
    const parsed = CreateTaskInput.parse({
      ...base,
      subtasks: [
        { title: '  Собрать цифры ', responsibleId: 'u2', dueDate: '2026-11-09', dueTime: '12:00', checklist: ['  Склад ', 'Касса'] },
        sub,
      ],
    })
    expect(parsed.subtasks).toEqual([
      { title: 'Собрать цифры', responsibleId: 'u2', dueDate: '2026-11-09', dueTime: '12:00', checklist: ['Склад', 'Касса'] },
      sub,
    ])
    expect(CreateTaskInput.parse({ ...base, subtasks: [] }).subtasks).toEqual([])
  })

  it('accepts the limits', () => {
    const most = Array.from({ length: MAX_SUBTASKS_AT_CREATE }, () => sub)
    expect(CreateTaskInput.safeParse({ ...base, subtasks: most }).success).toBe(true)
    const checklist = Array.from({ length: MAX_CHECKLIST_ITEMS }, (_, i) => `п${i}`)
    expect(CreateTaskInput.safeParse({ ...base, subtasks: [{ ...sub, checklist }] }).success).toBe(true)
  })

  it.each([
    ['too many subtasks', { ...base, subtasks: Array.from({ length: MAX_SUBTASKS_AT_CREATE + 1 }, () => sub) }],
    ['too many checklist items in a subtask', { ...base, subtasks: [{ ...sub, checklist: Array.from({ length: MAX_CHECKLIST_ITEMS + 1 }, (_, i) => `п${i}`) }] }],
    ['blank checklist item in a subtask', { ...base, subtasks: [{ ...sub, checklist: ['  '] }] }],
    ['empty subtask title', { ...base, subtasks: [{ ...sub, title: '' }] }],
    ['blank subtask title', { ...base, subtasks: [{ ...sub, title: '   ' }] }],
    ['long subtask title', { ...base, subtasks: [{ ...sub, title: 'x'.repeat(201) }] }],
    ['subtask without a due date', { ...base, subtasks: [{ title: 'Без срока', responsibleId: 'u2' }] }],
    ['impossible subtask date', { ...base, subtasks: [{ ...sub, dueDate: '2026-02-30' }] }],
    ['subtask time 24:00', { ...base, subtasks: [{ ...sub, dueTime: '24:00' }] }],
    ['subtask without a responsible', { ...base, subtasks: [{ title: 'Ничья', dueDate: '2026-11-09' }] }],
    ['empty subtask responsible', { ...base, subtasks: [{ ...sub, responsibleId: '' }] }],
    ['subtasks that are not a list', { ...base, subtasks: sub }],
  ])('rejects %s', (_, input) => {
    expect(CreateTaskInput.safeParse(input).success).toBe(false)
  })

  it('leaves the rest of a subtask to the server', () => {
    // Fields a row does not have are dropped: priority, coexecutors and the document are not chosen per subtask.
    const parsed = NewSubtaskInput.parse({ ...sub, priority: 'hot', coexecutorIds: ['u3'], requiresDocument: true })
    expect(parsed).toEqual(sub)
  })
})

describe('UpdateTaskInput', () => {
  it('does not invent defaults for absent fields', () => {
    expect(UpdateTaskInput.parse({ title: 'Новое' })).toEqual({ title: 'Новое' })
  })

  it('null clears dueTime and startDate', () => {
    expect(UpdateTaskInput.parse({ dueTime: null, startDate: null })).toEqual({ dueTime: null, startDate: null })
  })

  it('validates what is present', () => {
    expect(UpdateTaskInput.safeParse({ dueDate: '2026-13-01' }).success).toBe(false)
    expect(UpdateTaskInput.safeParse({ title: '' }).success).toBe(false)
  })
})

describe('replaceHot', () => {
  it('accepts only true, on create and on update', () => {
    expect(UpdateTaskInput.parse({ priority: 'hot', replaceHot: true })).toEqual({ priority: 'hot', replaceHot: true })
    expect(UpdateTaskInput.safeParse({ replaceHot: false }).success).toBe(false)
    expect(CreateTaskInput.parse({ title: 'Т', responsibleId: '00000000-0000-4000-8000-000000000001', dueDate: '2026-11-20', replaceHot: true }).replaceHot).toBe(true)
    expect(CreateTaskInput.safeParse({ title: 'Т', responsibleId: '00000000-0000-4000-8000-000000000001', dueDate: '2026-11-20', replaceHot: 1 }).success).toBe(false)
  })
})

describe('TransitionInput', () => {
  it('accepts a known status', () => {
    expect(TransitionInput.parse({ to: 'done', cancelled: true, comment: 'Не нужна' })).toEqual({
      to: 'done',
      cancelled: true,
      comment: 'Не нужна',
    })
  })

  it('rejects an unknown status', () => {
    expect(TransitionInput.safeParse({ to: 'archived' }).success).toBe(false)
  })
})

describe('TransitionInput.withSubtasks', () => {
  it('accepts only true and adds nothing when absent', () => {
    expect(TransitionInput.parse({ to: 'done', withSubtasks: true })).toEqual({ to: 'done', withSubtasks: true })
    expect(TransitionInput.safeParse({ to: 'done', withSubtasks: false }).success).toBe(false)
    expect(TransitionInput.safeParse({ to: 'done', withSubtasks: 1 }).success).toBe(false)
    expect(TransitionInput.parse({ to: 'done' })).toEqual({ to: 'done' })
  })
})

describe('DueChangeRequestInput', () => {
  it('needs a reason', () => {
    expect(DueChangeRequestInput.safeParse({ dueDate: '2026-11-12' }).success).toBe(false)
    expect(DueChangeRequestInput.safeParse({ dueDate: '2026-11-12', reason: '  ' }).success).toBe(false)
    expect(DueChangeRequestInput.safeParse({ dueDate: '2026-11-12', reason: 'x'.repeat(1001) }).success).toBe(false)
  })

  it('accepts a date, optional time and reason', () => {
    expect(DueChangeRequestInput.parse({ dueDate: '2026-11-12', dueTime: '12:00', reason: 'Ждём поставщика' })).toEqual({
      dueDate: '2026-11-12',
      dueTime: '12:00',
      reason: 'Ждём поставщика',
    })
  })
})
