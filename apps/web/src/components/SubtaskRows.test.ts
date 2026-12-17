import { MAX_SUBTASKS_AT_CREATE, CreateTaskInput } from '@task-manager/shared/model'
import { describe, expect, it } from 'vitest'
import {
  checkRows,
  followDue,
  isBlankRow,
  newSubtaskDraft,
  readRows,
  restoreRows,
  settleRows,
  toSubtaskInputs,
  type SubtaskDraft,
} from './SubtaskRows'
import { newTaskValues, toCreateInput } from './TaskForm'

const due = { dueDate: '2026-11-20', dueTime: '' }
const row = (over: Partial<SubtaskDraft> = {}): SubtaskDraft => ({ ...newSubtaskDraft(due), ...over })
const complete = (over: Partial<SubtaskDraft> = {}) => row({ title: 'Собрать цифры', responsibleId: 'u2', ...over })

describe('a new row', () => {
  it('starts with the due date and time of the task, followed, and its own key', () => {
    const first = newSubtaskDraft({ dueDate: '2026-11-20', dueTime: '10:00' })
    expect(first).toMatchObject({ title: '', responsibleId: '', dueDate: '2026-11-20', dueTime: '10:00', dueEdited: false, checklist: [], newItem: '' })
    expect(newSubtaskDraft(due).key).not.toBe(first.key)
  })
})

describe('followDue', () => {
  it('moves the rows nobody has changed the due date of, and leaves the others', () => {
    const own = row({ dueEdited: true, dueDate: '2026-11-12', dueTime: '09:00' })
    const same = row()
    const moved = followDue([same, own], { dueDate: '2026-12-01', dueTime: '15:30' })
    expect(moved[0]).toMatchObject({ key: same.key, dueDate: '2026-12-01', dueTime: '15:30', dueEdited: false })
    expect(moved[1]).toBe(own)
  })

  it('takes nothing else from what it is given, and keeps a row that is already right', () => {
    const rows = [row()]
    expect(followDue(rows, due)[0]).toBe(rows[0])
    const task = { dueDate: '2026-12-01', dueTime: '', title: 'Название задачи', responsibleId: 'u1' }
    expect(followDue(rows, task)[0]).toEqual({ ...rows[0], dueDate: '2026-12-01' })
  })
})

describe('blank rows', () => {
  it('counts a row nobody typed or chose anything in as blank, whatever its due date', () => {
    expect(isBlankRow(row())).toBe(true)
    expect(isBlankRow(row({ title: '   ', dueDate: '2026-12-01', dueEdited: true }))).toBe(true)
    expect(isBlankRow(row({ title: 'Раз' }))).toBe(false)
    expect(isBlankRow(row({ responsibleId: 'u2' }))).toBe(false)
    expect(isBlankRow(row({ checklist: ['Пункт'] }))).toBe(false)
    expect(isBlankRow(row({ newItem: 'не добавлен' }))).toBe(false)
  })

  it('reads a row of an older shape: what is missing is empty', () => {
    expect(isBlankRow({})).toBe(true)
    expect(isBlankRow({ title: 'Раз' })).toBe(false)
  })
})

describe('checkRows', () => {
  it('is quiet when every row with something in it is complete, blank rows included', () => {
    expect(checkRows([])).toBeNull()
    expect(checkRows([row(), complete(), row()])).toBeNull()
  })

  it('names the first row that lacks a title, a responsible or a date, counting blank rows', () => {
    expect(checkRows([row(), row({ responsibleId: 'u2' })])).toBe('Подзадача 2: укажите название.')
    expect(checkRows([complete(), row({ title: 'Свёрстать' })])).toBe('Подзадача 2: выберите ответственного.')
    expect(checkRows([complete(), complete({ dueDate: '' })])).toBe('Подзадача 2: укажите срок — дата обязательна.')
    expect(checkRows([complete({ title: '  ' }), complete({ dueDate: '' })])).toBe('Подзадача 1: укажите название.')
  })

  it('takes a lone checklist item for something in the row', () => {
    expect(checkRows([row({ checklist: ['Пункт'] })])).toBe('Подзадача 1: укажите название.')
  })
})

describe('settleRows', () => {
  it('adds the text left in «Новый пункт» as the last item and empties the field', () => {
    const [settled, plain] = settleRows([complete({ checklist: ['Раз'], newItem: '  Два ' }), complete()])
    expect(settled).toMatchObject({ checklist: ['Раз', 'Два'], newItem: '' })
    expect(plain).toMatchObject({ checklist: [], newItem: '' })
  })

  it('does not go past the limit of a checklist', () => {
    const full = Array.from({ length: 50 }, (_, i) => `п${i}`)
    expect(settleRows([complete({ checklist: full, newItem: 'лишний' })])[0]!.checklist).toEqual(full)
  })
})

describe('toSubtaskInputs', () => {
  it('sends the rows with something in them, as the server takes them', () => {
    const inputs = toSubtaskInputs([
      row(),
      complete({ title: '  Собрать цифры ', dueDate: '2026-11-12', dueTime: '10:30', checklist: ['Склад', 'Касса'] }),
      complete({ title: 'Сверстать', responsibleId: 'u3' }),
    ])
    expect(inputs).toEqual([
      { title: 'Собрать цифры', visibility: 'private', responsibleId: 'u2', dueDate: '2026-11-12', dueTime: '10:30', checklist: ['Склад', 'Касса'], divisionScope: 'unspecified', divisionId: null },
      { title: 'Сверстать', visibility: 'private', responsibleId: 'u3', dueDate: '2026-11-20', divisionScope: 'unspecified', divisionId: null },
    ])
    expect(toSubtaskInputs(undefined)).toEqual([])
  })
})

describe('readRows', () => {
  it('is no rows unless it is given a list, and drops what is no object', () => {
    for (const raw of [undefined, null, 'rows', 3, {}]) expect(readRows(raw, due)).toEqual([])
    expect(readRows([null, 'junk', 4, { title: 'Раз' }], due).map((r) => r.title)).toEqual(['Раз'])
  })

  it('makes a whole row of whatever it is given: what is missing or in a wrong shape is empty, the due date is the task\'s', () => {
    const [read] = readRows([{ title: 7, responsibleId: null, dueDate: 3, checklist: ['Раз', 4, null], newItem: [], dueEdited: 'yes' }], {
      dueDate: '2026-12-01',
      dueTime: '09:30',
    })
    expect(read).toEqual({
      divisionScope: 'unspecified', divisionId: null,
      key: 'row-0',
      title: '',
      responsibleId: '',
      dueDate: '2026-12-01',
      dueTime: '09:30',
      dueEdited: false,
      checklist: ['Раз'],
      newItem: '',
    })
  })

  it('keeps a row that is whole as it is, key included, and leaves its due date alone', () => {
    const whole = complete({ dueEdited: true, dueDate: '2026-11-12', dueTime: '09:00', checklist: ['Раз'], newItem: 'Два' })
    expect(readRows([whole], { dueDate: '2026-12-01', dueTime: '' })).toEqual([whole])
  })
})

describe('restoreRows', () => {
  const canPick = (id: string) => id !== 'gone'

  it('is no rows unless the draft has a list', () => {
    for (const raw of [undefined, null, 'rows', 3, {}]) expect(restoreRows(raw, due, canPick)).toEqual([])
  })

  it('gives a row of an older shape the defaults: a due date that follows the task, no checklist, a key', () => {
    const [restored] = restoreRows([{ title: 'Старая', responsibleId: 'u2' }], { dueDate: '2026-12-01', dueTime: '12:00' }, canPick)
    expect(restored).toEqual({
      divisionScope: 'unspecified', divisionId: null,
      key: expect.stringMatching(/^row-/),
      title: 'Старая',
      responsibleId: 'u2',
      dueDate: '2026-12-01',
      dueTime: '12:00',
      dueEdited: false,
      checklist: [],
      newItem: '',
    })
  })

  it('keeps the due date of a row that has its own, and the due date of the task for the others', () => {
    const rows = restoreRows(
      [
        { key: 'a', title: 'Своя', dueEdited: true, dueDate: '2026-11-12', dueTime: '09:00' },
        { key: 'b', title: 'Общая', dueEdited: false, dueDate: '2026-11-13', dueTime: '08:00' },
        { key: 'c', title: 'Очищена', dueEdited: true, dueDate: '', dueTime: '' },
      ],
      { dueDate: '2026-12-01', dueTime: '' },
      canPick,
    )
    expect(rows.map((r) => [r.key, r.dueDate, r.dueTime, r.dueEdited])).toEqual([
      ['a', '2026-11-12', '09:00', true],
      ['b', '2026-12-01', '', false],
      ['c', '', '', true],
    ])
  })

  it('drops somebody who can no longer be given a task, repairs the keys and the checklist, and keeps no more than the limit', () => {
    const rows = restoreRows(
      [
        { key: 'a', title: 'Раз', responsibleId: 'gone', checklist: ['Пункт', '  ', 7, 'Ещё'] },
        { key: 'a', title: 'Два', checklist: 'нет' },
        null,
        'мусор',
        ...Array.from({ length: 30 }, (_, i) => ({ title: `Ряд ${i}` })),
      ],
      due,
      canPick,
    )
    expect(rows).toHaveLength(MAX_SUBTASKS_AT_CREATE)
    expect(rows[0]).toMatchObject({ key: 'a', responsibleId: '', checklist: ['Пункт', 'Ещё'] })
    expect(rows[1]).toMatchObject({ title: 'Два', checklist: [] })
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length)
  })

  it('gives back rows that are fit to send', () => {
    const [restored] = restoreRows([{ title: 'Раз', responsibleId: 'u2', checklist: ['Пункт'] }], due, canPick)
    expect(checkRows([restored!])).toBeNull()
    expect(toSubtaskInputs([restored!])).toEqual([{ title: 'Раз', visibility: 'private', responsibleId: 'u2', dueDate: '2026-11-20', checklist: ['Пункт'], divisionScope: 'unspecified', divisionId: null }])
  })
})

describe('toCreateInput with subtasks', () => {
  const values = (subtasks: SubtaskDraft[]) => ({ ...newTaskValues('u1'), title: 'Отчёт', dueDate: '2026-11-20', subtasks })

  it('puts the rows with something in them into the body of a new task, and nothing when there are none', () => {
    const input = toCreateInput(values([row(), complete({ checklist: ['Раз'] })]))
    expect(input.subtasks).toEqual([{ title: 'Собрать цифры', visibility: 'private', responsibleId: 'u2', dueDate: '2026-11-20', checklist: ['Раз'], divisionScope: 'unspecified', divisionId: null }])
    expect(CreateTaskInput.safeParse(input).success).toBe(true)

    expect('subtasks' in toCreateInput(values([]))).toBe(false)
    expect('subtasks' in toCreateInput(values([row()]))).toBe(false)
  })

  it('never sends subtasks of a subtask', () => {
    expect('subtasks' in toCreateInput(values([complete()]), 'parent-id')).toBe(false)
    expect(toCreateInput(values([complete()]), 'parent-id').parentId).toBe('parent-id')
  })

  it('makes a body the server takes, with twenty rows', () => {
    const rows = Array.from({ length: MAX_SUBTASKS_AT_CREATE }, (_, i) => complete({ title: `Этап ${i + 1}`, responsibleId: '00000000-0000-4000-8000-000000000001' }))
    const input = toCreateInput({ ...values(rows), responsibleId: '00000000-0000-4000-8000-000000000001' })
    expect(CreateTaskInput.safeParse(input).success).toBe(true)
    expect(input.subtasks).toHaveLength(MAX_SUBTASKS_AT_CREATE)
  })
})
