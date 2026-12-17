import { describe, expect, it } from 'vitest'
import { effectiveView, initialView, movedPlacesAddress, parseView } from './tasksView'

describe('initialView', () => {
  it('opens the list on a new visit, independently of department access', () => {
    expect(initialView(null, null, true)).toBe('list')
    expect(initialView(null, 'list', true)).toBe('list')
  })

  it('then keeps the view last chosen on the switch', () => {
    expect(initialView('board', null, true)).toBe('board')
    expect(initialView('list', null, true)).toBe('list')
    expect(initialView('places', 'list', true)).toBe('places')
  })

  it('keeps explicit old list/board choices and safely defaults when department access is gone', () => {
    expect(initialView(null, null, false)).toBe('list')
    expect(initialView(null, 'board', false)).toBe('board')
    expect(initialView(null, 'list', false)).toBe('list')
    expect(initialView('list', null, false)).toBe('list')
    expect(initialView('board', 'list', false)).toBe('board')
    // «Отделы» chosen while the screen was shown, and the screen is gone since.
    expect(initialView('places', 'list', false)).toBe('list')
    expect(initialView('places', null, false)).toBe('list')
  })

  it('ignores a stored value it does not know', () => {
    expect(initialView('kanban', null, true)).toBe('list')
    expect(initialView('kanban', 'list', false)).toBe('list')
  })
})

describe('effectiveView', () => {
  it('shows «Канбан» to someone asking for «Отделы» without seeing that screen', () => {
    expect(effectiveView('places', false)).toBe('board')
    expect(effectiveView('places', true)).toBe('places')
  })

  it('leaves «Канбан» and «Список» as they are', () => {
    expect(effectiveView('board', false)).toBe('board')
    expect(effectiveView('list', false)).toBe('list')
    expect(effectiveView('list', true)).toBe('list')
  })
})

describe('parseView', () => {
  it('knows the three views and nothing else', () => {
    expect(parseView('places')).toBe('places')
    expect(parseView('board')).toBe('board')
    expect(parseView('list')).toBe('list')
    expect(parseView('')).toBeNull()
    expect(parseView('structure')).toBeNull()
    expect(parseView('list,board')).toBeNull()
  })
})

describe('movedPlacesAddress', () => {
  it('moves the old tab of «Сотрудники» to the view «Отделы» of «Задачи»', () => {
    expect(movedPlacesAddress('?s=people&tab=places')).toEqual({ s: null, tab: null, view: 'places' })
    expect(movedPlacesAddress('?tab=places&s=people&view=list&unit=u1')).toEqual({ s: null, tab: null, view: 'places' })
  })

  it('leaves every other address alone', () => {
    expect(movedPlacesAddress('')).toBeNull()
    expect(movedPlacesAddress('?s=people')).toBeNull()
    expect(movedPlacesAddress('?s=people&tab=structure')).toBeNull()
    expect(movedPlacesAddress('?tab=places')).toBeNull()
    expect(movedPlacesAddress('?s=admin&tab=places')).toBeNull()
  })
})
