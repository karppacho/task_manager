import { describe, expect, it } from 'vitest'
import {
  NO_FILTERS,
  filterTasks,
  hasActiveFilters,
  hasClosedPeriod,
  isAuthored,
  isMine,
  matchedOnlyInChat,
  matchesClosedPeriod,
  matchesDue,
  matchesQuery,
  normalizeSearch,
  sortTasks,
  type TaskFilters,
  type TaskListItem,
} from './task-filters'
import { makeTask } from './testing'
import type { Task } from './types'

const TODAY = '2026-11-10'

function item(overrides: Partial<Task> = {}, extra: Partial<Omit<TaskListItem, 'task'>> = {}): TaskListItem {
  const task = makeTask(overrides)
  return { task, unit: null, hot: task.priority === 'hot' && task.status !== 'done', overdue: false, ...extra }
}
const ids = (items: TaskListItem[]) => items.map((i) => i.task.id)
const only = (patch: Partial<TaskFilters>): TaskFilters => ({ ...NO_FILTERS, ...patch })

describe('matchesQuery', () => {
  const task = { title: 'Подготовить отчёт', description: 'Квартальные продажи по регионам' }
  it('finds text in the title and in the description, in any case', () => {
    expect(matchesQuery(task, 'ОТЧЁТ')).toBe(true)
    expect(matchesQuery(task, 'продажи')).toBe(true)
    expect(matchesQuery(task, 'склад')).toBe(false)
  })
  it('needs every word, anywhere', () => {
    expect(matchesQuery(task, 'отчёт регионам')).toBe(true)
    expect(matchesQuery(task, 'отчёт склад')).toBe(false)
  })
  it('matches everything for an empty query', () => {
    expect(matchesQuery(task, '   ')).toBe(true)
  })
  it('does not tell е from ё, in the text and in the name', () => {
    expect(normalizeSearch('Ёлка ЁЖ')).toBe('елка еж')
    const reports = { title: 'Закрыть авансовые отчёты', description: '' }
    for (const query of ['отчет', 'отчёт', 'ОТЧЕТ']) expect(matchesQuery(reports, query)).toBe(true)
    expect(matchesQuery(reports, 'отчетность')).toBe(false)
    expect(matchesQuery(task, 'Ковалев', { firstName: 'Илья', lastName: 'Ковалёв' })).toBe(true)
    expect(matchesQuery(task, 'Ковалёв', { firstName: 'Илья', lastName: 'Ковалев' })).toBe(true)
  })
  it('finds the responsible by first or last name, together with the text', () => {
    const responsible = { firstName: 'Ирина', lastName: 'Соколова' }
    expect(matchesQuery(task, 'соколова', responsible)).toBe(true)
    expect(matchesQuery(task, 'Ирина отчёт', responsible)).toBe(true)
    expect(matchesQuery(task, 'соколова склад', responsible)).toBe(false)
    expect(matchesQuery(task, 'соколова')).toBe(false)
  })
  it('lets the list filter by the responsible name', () => {
    const mine = item({ id: 'mine', title: 'Отчёт' }, { responsible: { firstName: 'Ирина', lastName: 'Соколова' } })
    const theirs = item({ id: 'theirs', title: 'Отчёт' }, { responsible: { firstName: 'Олег', lastName: 'Петров' } })
    expect(ids(filterTasks([mine, theirs], only({ query: 'соколов' }), TODAY))).toEqual(['mine'])
  })
})

describe('chat matches', () => {
  const found = item({ id: 'chat', title: 'Закупка', description: '' })
  const other = item({ id: 'other', title: 'Уборка', description: '' })
  const matches = new Set(['chat'])
  it('adds tasks found in the chat to the text matches', () => {
    const filters = only({ query: 'закупка' })
    expect(ids(filterTasks([found, other], filters, TODAY, undefined, matches))).toEqual(['chat'])
    expect(ids(filterTasks([found, other], only({ query: 'договор' }), TODAY, undefined, matches))).toEqual(['chat'])
  })
  it('does not widen the other filters', () => {
    const filters = only({ query: 'договор', status: 'done' })
    expect(filterTasks([found, other], filters, TODAY, undefined, matches)).toEqual([])
  })
  it('behaves as before without matches', () => {
    expect(filterTasks([found, other], only({ query: 'договор' }), TODAY)).toEqual([])
  })
  it('marks only tasks that matched through the chat alone', () => {
    expect(matchedOnlyInChat(found, 'договор', matches)).toBe(true)
    expect(matchedOnlyInChat(found, 'закупка', matches)).toBe(false)
    expect(matchedOnlyInChat(other, 'договор', matches)).toBe(false)
    expect(matchedOnlyInChat(found, 'договор')).toBe(false)
    const named = { ...found, responsible: { firstName: 'Ирина', lastName: 'Соколова' } }
    expect(matchedOnlyInChat(named, 'соколова', matches)).toBe(false)
  })
})

describe('matchesDue', () => {
  const at = (dueDate: string, overdue = false) => ({ task: makeTask({ dueDate }), overdue })
  it('splits tasks into overdue, today, this week and later', () => {
    expect(matchesDue(at('2026-11-09', true), 'overdue', TODAY)).toBe(true)
    expect(matchesDue(at('2026-11-10'), 'overdue', TODAY)).toBe(false)
    expect(matchesDue(at('2026-11-10'), 'today', TODAY)).toBe(true)
    expect(matchesDue(at('2026-11-11'), 'week', TODAY)).toBe(true)
    expect(matchesDue(at('2026-11-17'), 'week', TODAY)).toBe(true)
    expect(matchesDue(at('2026-11-18'), 'week', TODAY)).toBe(false)
    expect(matchesDue(at('2026-11-18'), 'later', TODAY)).toBe(true)
    expect(matchesDue(at('2026-11-10'), 'later', TODAY)).toBe(false)
  })
  it('counts a day across a month end', () => {
    expect(matchesDue(at('2026-12-02'), 'week', '2026-11-30')).toBe(true)
    expect(matchesDue(at('2026-12-08'), 'week', '2026-11-30')).toBe(false)
  })
})

describe('filterTasks', () => {
  const items = [
    item({ id: 'a', responsibleId: 'r1', authorId: 'u1', status: 'new', priority: 'low' }, { unit: { id: 'sales' } }),
    item({ id: 'b', responsibleId: 'r2', authorId: 'u1', status: 'in_progress', priority: 'hot', description: 'срочно' }, { unit: { id: 'sales' } }),
    item({ id: 'c', responsibleId: 'r1', authorId: 'u2', status: 'done', priority: 'high' }, { unit: { id: 'tech' } }),
    item({ id: 'd', responsibleId: 'r3', authorId: 'u2', status: 'new', priority: 'low', dueDate: '2026-11-01' }, { overdue: true }),
  ]
  it('keeps everything without filters', () => {
    expect(ids(filterTasks(items, NO_FILTERS, TODAY))).toEqual(['a', 'b', 'c', 'd'])
    expect(hasActiveFilters(NO_FILTERS)).toBe(false)
  })
  it('filters by each field', () => {
    expect(ids(filterTasks(items, only({ responsibleId: 'r1' }), TODAY))).toEqual(['a', 'c'])
    expect(ids(filterTasks(items, only({ authorId: 'u2' }), TODAY))).toEqual(['c', 'd'])
    expect(ids(filterTasks(items, only({ unitId: 'sales' }), TODAY))).toEqual(['a', 'b'])
    expect(ids(filterTasks(items, only({ status: 'new' }), TODAY))).toEqual(['a', 'd'])
    expect(ids(filterTasks(items, only({ priority: 'hot' }), TODAY))).toEqual(['b'])
    expect(ids(filterTasks(items, only({ due: 'overdue' }), TODAY))).toEqual(['d'])
    expect(ids(filterTasks(items, only({ query: 'срочно' }), TODAY))).toEqual(['b'])
  })
  it('combines filters', () => {
    expect(ids(filterTasks(items, only({ responsibleId: 'r1', status: 'new' }), TODAY))).toEqual(['a'])
    expect(ids(filterTasks(items, only({ unitId: 'sales', priority: 'hot', authorId: 'u2' }), TODAY))).toEqual([])
    expect(hasActiveFilters(only({ status: 'done' }))).toBe(true)
  })
  it('«Мои задачи» keeps tasks where the viewer is the responsible, and combines with filters', () => {
    expect(ids(filterTasks(items, NO_FILTERS, TODAY, { id: 'r1', mineOnly: true }))).toEqual(['a', 'c'])
    expect(ids(filterTasks(items, only({ status: 'done' }), TODAY, { id: 'r1', mineOnly: true }))).toEqual(['c'])
    expect(ids(filterTasks(items, NO_FILTERS, TODAY, { id: 'r1', mineOnly: false }))).toHaveLength(4)
    // Author and coexecutor are not «mine».
    expect(isMine(makeTask({ authorId: 'r1', responsibleId: 'r2', coexecutorIds: ['r1'] }), 'r1')).toBe(false)
  })
  it('«Поставленные мной» keeps tasks the viewer set, and combines with filters', () => {
    const authored = { id: 'u2', mineOnly: false, authoredOnly: true }
    expect(ids(filterTasks(items, NO_FILTERS, TODAY, authored))).toEqual(['c', 'd'])
    expect(ids(filterTasks(items, only({ status: 'new' }), TODAY, authored))).toEqual(['d'])
    // A task set for oneself is in both lists.
    const own = [item({ id: 'e', responsibleId: 'u1', authorId: 'u1' }), ...items]
    expect(ids(filterTasks(own, NO_FILTERS, TODAY, { id: 'u1', mineOnly: false, authoredOnly: true }))).toEqual(['e', 'a', 'b'])
    expect(ids(filterTasks(own, NO_FILTERS, TODAY, { id: 'u1', mineOnly: true }))).toEqual(['e'])
    // Responsible and coexecutor did not set it.
    expect(isAuthored(makeTask({ authorId: 'r2', responsibleId: 'r1', coexecutorIds: ['r3'] }), 'r1')).toBe(false)
    expect(isAuthored(makeTask({ authorId: 'r2', responsibleId: 'r1', coexecutorIds: ['r3'] }), 'r3')).toBe(false)
  })
})

describe('sortTasks', () => {
  const items = [
    item({ id: 'low-late', priority: 'low', dueDate: '2026-12-01', createdAt: '2026-10-01T00:00:00Z' }),
    item({ id: 'hot', priority: 'hot', dueDate: '2026-11-20', createdAt: '2026-10-03T00:00:00Z' }),
    item({ id: 'high-soon', priority: 'high', dueDate: '2026-11-11', createdAt: '2026-10-02T00:00:00Z' }),
    item({ id: 'done', status: 'done', priority: 'hot', dueDate: '2026-11-01', createdAt: '2026-10-04T00:00:00Z' }),
    item({ id: 'overdue', priority: 'medium', dueDate: '2026-11-05', createdAt: '2026-10-05T00:00:00Z' }, { overdue: true }),
  ]
  it('by urgency: open first, hot, overdue, then the nearest deadline', () => {
    expect(ids(sortTasks(items, 'urgency'))).toEqual(['hot', 'overdue', 'high-soon', 'low-late', 'done'])
  })
  it('by due date: nearest first, a timed deadline before a whole-day one', () => {
    expect(ids(sortTasks(items, 'due'))).toEqual(['done', 'overdue', 'high-soon', 'hot', 'low-late'])
    const a = item({ id: 'day', dueDate: '2026-11-11', dueTime: null })
    const b = item({ id: 'timed', dueDate: '2026-11-11', dueTime: '10:00' })
    expect(ids(sortTasks([a, b], 'due'))).toEqual(['timed', 'day'])
  })
  it('by created date: newest first', () => {
    expect(ids(sortTasks(items, 'created'))).toEqual(['overdue', 'done', 'hot', 'high-soon', 'low-late'])
  })
  it('by priority: hot, high, medium, low; ties by urgency', () => {
    expect(ids(sortTasks(items, 'priority'))).toEqual(['hot', 'done', 'high-soon', 'overdue', 'low-late'])
  })
  it('does not change the input', () => {
    const copy = ids(items)
    sortTasks(items, 'priority')
    expect(ids(items)).toEqual(copy)
  })
})

describe('closed period (archive)', () => {
  const closed = (completedAt: string | null, extra: Partial<Task> = {}) => item({ status: 'done', completedAt, ...extra })

  it('takes the Moscow day: 23:30 UTC is already the next day', () => {
    const task = { completedAt: '2026-10-05T23:30:00.000Z' }
    expect(matchesClosedPeriod(task, '2026-10-06', '2026-10-06')).toBe(true)
    expect(matchesClosedPeriod(task, '2026-10-05', '2026-10-05')).toBe(false)
  })
  it('includes both ends', () => {
    const a = closed('2026-10-10T09:00:00.000Z', { id: 'a' })
    const b = closed('2026-10-20T20:59:59.000Z', { id: 'b' })
    const c = closed('2026-10-20T21:00:00.000Z', { id: 'c' }) // 21 Oct 00:00 Moscow
    const f = only({ closedFrom: '2026-10-10', closedTo: '2026-10-20' })
    expect(ids(filterTasks([a, b, c], f, TODAY))).toEqual(['a', 'b'])
  })
  it('works with only «from» or only «to»', () => {
    const a = closed('2026-10-01T10:00:00.000Z', { id: 'a' })
    const b = closed('2026-10-15T10:00:00.000Z', { id: 'b' })
    expect(ids(filterTasks([a, b], only({ closedFrom: '2026-10-10' }), TODAY))).toEqual(['b'])
    expect(ids(filterTasks([a, b], only({ closedTo: '2026-10-10' }), TODAY))).toEqual(['a'])
  })
  it('drops tasks without completedAt', () => {
    const open = item({ id: 'open', completedAt: null })
    expect(filterTasks([open], only({ closedFrom: '2026-01-01' }), TODAY)).toEqual([])
    expect(filterTasks([open], only({ closedTo: '2030-01-01' }), TODAY)).toEqual([])
  })
  it('finds nothing when «from» is later than «to»', () => {
    const a = closed('2026-10-15T10:00:00.000Z')
    expect(filterTasks([a], only({ closedFrom: '2026-10-20', closedTo: '2026-10-10' }), TODAY)).toEqual([])
  })
  it('combines with the other filters', () => {
    const a = closed('2026-10-15T10:00:00.000Z', { id: 'a', title: 'Отчёт', responsibleId: 'u1' })
    const b = closed('2026-10-15T10:00:00.000Z', { id: 'b', title: 'Склад', responsibleId: 'u1' })
    const c = closed('2026-10-15T10:00:00.000Z', { id: 'c', title: 'Отчёт', responsibleId: 'u2' })
    const f = only({ closedFrom: '2026-10-01', closedTo: '2026-10-31', query: 'отчёт', responsibleId: 'u1', status: 'done' })
    expect(ids(filterTasks([a, b, c], f, TODAY))).toEqual(['a'])
  })
  it('counts as an active filter (which also shows done tasks in the list)', () => {
    expect(hasActiveFilters(only({ closedTo: '2026-10-01' }))).toBe(true)
    expect(hasClosedPeriod(only({ closedFrom: '2026-10-01' }))).toBe(true)
    expect(hasClosedPeriod(NO_FILTERS)).toBe(false)
  })
})
