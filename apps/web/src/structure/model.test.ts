import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { belongsToDivision, filterTasks, NO_FILTERS } from '@task-manager/shared/model'
import { mockApi } from '../api/mock'
import { buildLookup } from '../workspace'
import { newTaskValues, toCreateInput, toUpdateInput, taskValues } from '../components/TaskForm'
import { followDue, readRows, toSubtaskInputs } from '../components/SubtaskRows'
import { archiveQueryOf, feedKey } from '../archive'
import { TaskDivisionField } from './DivisionFields'
import { officeAddressDetail, upgradeWorkspace, upgradeTaskDivision } from './model'
import { buildPlaceCards, searchCards } from '../offices/model'
import { divisionTree, divisionPlacePeople } from './presentation'
import { taskContextProblem } from './taskContext'

describe('company structure presentation and old snapshots', () => {
  it('shows and finds explicit office addresses without deriving or duplicating legacy addresses', async () => {
    expect(officeAddressDetail({ name: 'Примерная', address: 'ул. Примерная, д.1' })).toBe('ул. Примерная, д.1')
    expect(officeAddressDetail({ name: 'Общий офис · УЛ. ПРИМЕРНАЯ,   Д.1', address: 'ул. Примерная, д.1' })).toBeNull()
    expect(officeAddressDetail({ name: 'Офис · ул. Примерная, д.1' })).toBeNull()
    const state = await mockApi.loadWorkspace()
    const office = state.offices[0]
    office.address = 'Уникальный явный адрес, 36'
    const lookup = buildLookup(state, new Date())
    const cards = buildPlaceCards(state.users, lookup, state.tasks, lookup.now)
    expect(cards.find(card => card.officeId === office.id)?.address).toBe(office.address)
    expect(searchCards(cards, 'Уникальный явный адрес')).toEqual(cards.filter(card => card.officeId === office.id))
  })

  it('upgrades only missing fields, preserving selected-empty as an invalid new value', async () => {
    const source = await mockApi.loadWorkspace()
    const old = structuredClone(source)
    for (const person of [old.me, ...old.users]) for (const key of ['divisionScope', 'divisionIds', 'headedUnitIds']) delete (person as unknown as Record<string, unknown>)[key]
    for (const item of old.units) for (const key of ['divisionScope', 'divisionIds', 'headUserId']) delete (item as unknown as Record<string, unknown>)[key]
    for (const task of old.tasks) { delete (task as unknown as Record<string, unknown>).divisionScope; delete (task as unknown as Record<string, unknown>).divisionId }
    delete (old as unknown as Record<string, unknown>).divisions
    const upgraded = upgradeWorkspace(old)
    expect(upgraded.me.divisionScope).toBe('unspecified')
    expect(upgraded.me.divisionIds).toEqual([])
    expect(upgraded.divisions).toEqual([])
    expect(upgraded.units[0]).toMatchObject({ divisionScope: 'all', divisionIds: [], headUserId: null })
    expect(upgraded.tasks[0]).toMatchObject({ divisionScope: 'unspecified', divisionId: null })
    source.users[1].divisionScope = 'selected'; source.users[1].divisionIds = []
    expect(upgradeWorkspace(source).users[1]).toEqual(source.users[1])
  })

  it('keeps context ancestors once and excludes them from matching counts', async () => {
    const state = await mockApi.loadWorkspace()
    const brand = state.divisions[0].id
    const owner = { ...state.me, divisionScope: 'unspecified' as const, divisionIds: [] }
    const boss = { ...state.users[1], id: 'boss', managerId: owner.id, divisionScope: 'unspecified' as const, divisionIds: [] }
    const worker = { ...state.users[2], id: 'worker', managerId: boss.id, divisionScope: 'selected' as const, divisionIds: [brand] }
    const model = divisionTree([owner, boss, worker], brand)
    expect(model.people.map(person => person.id)).toEqual([owner.id, 'boss', 'worker'])
    expect([...model.matched]).toEqual(['worker'])
    expect(model.counts.get(owner.id)).toBe(1)
    expect(model.counts.get('boss')).toBe(1)
  })

  it('applies department scope only to department overview, not the company people directory', async () => {
    const state = await mockApi.loadWorkspace()
    const [projectA, , projectC] = state.divisions
    const person = { ...state.users[1], divisionScope: 'all' as const, divisionIds: [] }
    const unit = { ...state.units.find(item => item.id === person.unitId)!, divisionScope: 'selected' as const, divisionIds: [projectC.id] }
    expect(belongsToDivision(person, projectA.id)).toBe(true)
    expect(divisionPlacePeople([person], { units: new Map([[unit.id, unit]]) }, projectA.id)).toEqual([])
    expect(divisionPlacePeople([person], { units: new Map([[unit.id, unit]]) }, projectC.id)).toEqual([person])
  })

  it('combines employee and task filters independently and includes company tasks only by opt-in', async () => {
    const state = await mockApi.loadWorkspace()
    const lookup = buildLookup(state, new Date())
    const [projectA, projectB] = state.divisions
    const responsible = { ...state.users[1], divisionScope: 'selected' as const, divisionIds: [projectA.id] }
    const base = { ...state.tasks[0], responsibleId: responsible.id }
    const tasks = [{ ...base, id: 'brand', divisionScope: 'division' as const, divisionId: projectB.id }, { ...base, id: 'common', divisionScope: 'company' as const, divisionId: null }]
    const rows = tasks.map(task => ({ task, responsible, unit: null, hot: false, overdue: false }))
    const filters = { ...NO_FILTERS, employeeDivisionId: projectA.id, taskDivisionId: projectB.id }
    expect(filterTasks(rows, filters, lookup.today).map(row => row.task.id)).toEqual(['brand'])
    expect(filterTasks(rows, { ...filters, includeCompany: true }, lookup.today).map(row => row.task.id)).toEqual(['brand', 'common'])
    expect(filterTasks(rows, { ...filters, employeeDivisionId: projectB.id }, lookup.today)).toEqual([])
    const query = archiveQueryOf({ ...filters, includeCompany: true }, { viewerId: state.me.id, mineOnly: false, authoredOnly: false })
    expect(query).toMatchObject({ employeeDivisionId: projectA.id, taskDivisionId: projectB.id, includeCompany: true })
    expect(feedKey(query)).not.toBe(feedKey({ ...query, includeCompany: false }))
  })

  it('serializes old drafts and preserves context across responsible/due changes and new child rows', async () => {
    const state = await mockApi.loadWorkspace()
    const original = taskValues(state.tasks[0])
    expect(toUpdateInput(original, { ...original, responsibleId: 'other' })).toEqual({ responsibleId: 'other' })
    const draft = newTaskValues('worker')
    delete draft.divisionScope; delete draft.divisionId
    expect(toCreateInput(draft)).toMatchObject({ divisionScope: 'unspecified', divisionId: null })
    const child = { key: 'child', title: 'Child', responsibleId: 'worker', dueDate: '2026-12-01', dueTime: '', dueEdited: false, checklist: [], newItem: '', divisionScope: 'division' as const, divisionId: state.divisions[1].id }
    const rows = followDue(readRows([child], draft), { dueDate: '2026-12-03', dueTime: '' })
    expect(toSubtaskInputs(rows)[0]).toMatchObject({ divisionScope: 'division', divisionId: state.divisions[1].id })
    expect(upgradeTaskDivision({ divisionScope: 'division', divisionId: state.divisions[0].id })).toEqual({ divisionScope: 'division', divisionId: state.divisions[0].id })
  })

  it('shows the archived context of a new child/draft and blocks creation; an existing task may retain it', async () => {
    const state = await mockApi.loadWorkspace()
    const archived = { ...state.divisions[0], archivedAt: new Date().toISOString() }
    const parentContext = { divisionScope: 'division' as const, divisionId: archived.id }
    const divisions = new Map([[archived.id, archived]])
    expect(taskContextProblem(parentContext, divisions)).toContain('архивировано')
    expect(taskContextProblem(parentContext, divisions, archived.id)).toBeNull()
    expect(taskContextProblem({ divisionScope: 'selected', divisionId: null }, divisions)).toContain('не согласовано')
    const markup = renderToStaticMarkup(createElement(TaskDivisionField, { value: parentContext, divisions: [archived], onChange: () => {} }))
    expect(markup).toContain('Подразделение недоступно или архивировано')
    expect(markup).toContain('selected=""')
  })
})
