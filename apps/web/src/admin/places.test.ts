import { describe, expect, it } from 'vitest'
import { ApiRequestError } from '../api/http'
import { confirmPeopleFrom, deleteQuestion, fillResultText, leftWithout, membersText, peopleText, sortedPlaces } from './places'

describe('deleting a department or an office', () => {
  it('asks about the place by its name', () => {
    expect(deleteQuestion('Поддержка')).toBe('Удалить «Поддержка»?')
  })

  it('says how many people are left without it, in the right form', () => {
    expect(leftWithout('unit', 1)).toBe('1 человек останется без отдела')
    expect(leftWithout('unit', 2)).toBe('2 человека останутся без отдела')
    expect(leftWithout('unit', 4)).toBe('4 человека останутся без отдела')
    expect(leftWithout('unit', 5)).toBe('5 человек останутся без отдела')
    expect(leftWithout('unit', 12)).toBe('12 человек останутся без отдела')
    expect(leftWithout('unit', 21)).toBe('21 человек останется без отдела')
    expect(leftWithout('office', 3)).toBe('3 человека останутся без офиса')
    expect(leftWithout('office', 11)).toBe('11 человек останутся без офиса')
  })

  it('says nothing about a place with nobody: only the question remains', () => {
    expect(leftWithout('unit', 0)).toBe('')
    expect(leftWithout('office', 0)).toBe('')
  })

  it('reads the real number out of 409 confirm_required', () => {
    const asked = new ApiRequestError(409, { error: 'confirm_required', message: 'Число сотрудников изменилось', details: { people: 7 } })
    expect(confirmPeopleFrom(asked)).toBe(7)
    expect(confirmPeopleFrom(new ApiRequestError(409, { error: 'confirm_required', details: { people: 0 } }))).toBe(0)
  })

  it('ignores every other answer', () => {
    expect(confirmPeopleFrom(new ApiRequestError(409, { error: 'name_taken', details: { people: 3 } }))).toBeNull()
    expect(confirmPeopleFrom(new ApiRequestError(409, { error: 'confirm_required' }))).toBeNull()
    expect(confirmPeopleFrom(new ApiRequestError(409, { error: 'confirm_required', details: { people: '3' } }))).toBeNull()
    expect(confirmPeopleFrom(new ApiRequestError(409, { error: 'confirm_required', details: { people: -1 } }))).toBeNull()
    expect(confirmPeopleFrom(new ApiRequestError(403, { error: 'forbidden' }))).toBeNull()
    expect(confirmPeopleFrom(new Error('boom'))).toBeNull()
    expect(confirmPeopleFrom(null)).toBeNull()
  })
})

describe('«Заполнить пустые офисы по руководителям»', () => {
  it('reports what was filled, skipped and already set', () => {
    expect(fillResultText({ filled: 4, skippedNoManagerOffice: 2, alreadySet: 9 })).toBe('Заполнено 4; пропущено, у руководителя нет офиса, — 2; уже было — 9')
    expect(fillResultText({ filled: 0, skippedNoManagerOffice: 0, alreadySet: 0 })).toBe('Заполнено 0; пропущено, у руководителя нет офиса, — 0; уже было — 0')
  })
})

describe('numbers', () => {
  it('counts people and members', () => {
    expect(peopleText(1)).toBe('1 человек')
    expect(peopleText(3)).toBe('3 человека')
    expect(peopleText(0)).toBe('0 человек')
    expect(membersText(1)).toBe('1 участник')
    expect(membersText(2)).toBe('2 участника')
    expect(membersText(7)).toBe('7 участников')
  })
})

describe('sortedPlaces', () => {
  it('orders by the server’s sort, then by name', () => {
    const place = (name: string, sort: number) => ({ id: name, name, sort, people: 0 })
    expect(sortedPlaces([place('Яблоко', 20), place('Бета', 10), place('Альфа', 10)]).map((p) => p.name)).toEqual(['Альфа', 'Бета', 'Яблоко'])
  })
})
