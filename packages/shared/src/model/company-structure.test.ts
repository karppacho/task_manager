import { describe, expect, it } from 'vitest'
import { CreateUserInput, UpdateUserInput, TaskSearchQuery, TaskArchiveQuery } from './api'
import { CreateTaskInput, NewSubtaskInput } from './schemas'
import { allowedActions, canSee } from './policy'
import { COMPANY, COMPANY_ORG, makeTask, person } from './testing'
import {
  belongsToDivision, DepartmentDivisions, departmentCoversDivision, DivisionInput, DivisionName, divisionNameKey,
  EmployeeDivisions, matchesDepartmentDivision, normalizeDivisionIds, OfficeStructureInput, TaskDivision, taskMatchesDivision,
} from './company-structure'

const projectA = '10000000-0000-4000-8000-000000000001'
const projectB = '10000000-0000-4000-8000-000000000002'
const projectC = '10000000-0000-4000-8000-000000000003'
const future = '10000000-0000-4000-8000-000000000004'

describe('business divisions: labels without access changes', () => {
  it('keeps company and unspecified filters exclusive and rejects contradictory HTTP selections', () => {
    const contexts = [
      { divisionScope: 'division' as const, divisionId: projectB },
      { divisionScope: 'company' as const, divisionId: null },
      { divisionScope: 'unspecified' as const, divisionId: null },
    ]
    for (const scope of ['company', 'unspecified'] as const) {
      expect(contexts.filter(task => taskMatchesDivision(task, null, false, scope)).map(task => task.divisionScope)).toEqual([scope])
      expect(TaskSearchQuery.parse({ q: 'слово', taskDivisionScope: scope })).toMatchObject({ taskDivisionScope: scope })
      expect(TaskArchiveQuery.parse({ taskDivisionScope: scope })).toMatchObject({ taskDivisionScope: scope })
      for (const conflict of [{ taskDivisionId: projectB }, { includeCompany: 'true' }]) {
        expect(TaskSearchQuery.safeParse({ q: 'слово', taskDivisionScope: scope, ...conflict }).success).toBe(false)
        expect(TaskArchiveQuery.safeParse({ taskDivisionScope: scope, ...conflict }).success).toBe(false)
      }
    }
    for (const scope of ['division', 'all', 'unknown', '']) {
      expect(TaskSearchQuery.safeParse({ q: 'слово', taskDivisionScope: scope }).success).toBe(false)
      expect(TaskArchiveQuery.safeParse({ taskDivisionScope: scope }).success).toBe(false)
    }
    // Existing clients can still explicitly combine a concrete division with company tasks.
    expect(TaskSearchQuery.parse({ q: 'слово', taskDivisionId: projectB, includeCompany: 'true' }).includeCompany).toBe(true)
  })
  it('validates complete employee membership writes and task creation, with safe legacy requests', () => {
    const employee = { login: 'new.employee', firstName: 'Имя', lastName: 'Фамилия' }
    expect(CreateUserInput.safeParse(employee).success).toBe(true)
    for (const invalid of [{ divisionScope: 'selected', divisionIds: [] }, { divisionScope: 'all', divisionIds: [projectA] }, { divisionIds: [projectA] }]) {
      expect(CreateUserInput.safeParse({ ...employee, ...invalid }).success).toBe(false)
      expect(UpdateUserInput.safeParse(invalid).success).toBe(false)
    }
    expect(UpdateUserInput.parse({ divisionScope: 'selected', divisionIds: [projectA] })).toEqual({ divisionScope: 'selected', divisionIds: [projectA] })
    const task = { title: 'Задача', responsibleId: 'e1', dueDate: '2099-12-20' }
    expect(CreateTaskInput.safeParse(task).success).toBe(true)
    for (const invalid of [{ divisionScope: 'division' }, { divisionScope: 'company', divisionId: projectA }, { divisionId: projectA }]) {
      expect(CreateTaskInput.safeParse({ ...task, ...invalid }).success).toBe(false)
      expect(NewSubtaskInput.safeParse({ ...task, ...invalid }).success).toBe(false)
    }
  })
  it('division context, employee coverage and head labels cannot add task access or actions', () => {
    const task = makeTask({ authorId: 'M1', responsibleId: 'E1', coexecutorIds: [] })
    for (const member of COMPANY) {
      const actor = person(member.id)
      const visible = canSee(actor, task, { org: COMPANY_ORG })
      const actions = allowedActions(actor, task, { org: COMPANY_ORG })
      for (const divisionScope of ['unspecified', 'company', 'division'] as const) {
        const changed = { ...task, divisionScope, divisionId: divisionScope === 'division' ? projectA : null }
        expect(canSee(actor, changed, { org: COMPANY_ORG })).toBe(visible)
        expect(allowedActions(actor, changed, { org: COMPANY_ORG })).toEqual(actions)
      }
    }
  })
  it('keeps a fixed current selection distinct from all future directions', () => {
    const selected = EmployeeDivisions.parse({ divisionScope: 'selected', divisionIds: [projectA, projectB, projectC] })
    const all = EmployeeDivisions.parse({ divisionScope: 'all', divisionIds: [] })
    expect(belongsToDivision(selected, future)).toBe(false)
    expect(belongsToDivision(all, future)).toBe(true)
    expect(belongsToDivision({ divisionScope: 'unspecified', divisionIds: [] }, projectA)).toBe(false)
    expect(belongsToDivision({ divisionScope: 'unspecified', divisionIds: [] }, null)).toBe(true)
  })
  it('rejects an empty selected list, duplicate links and stale explicit links in other modes', () => {
    for (const schema of [EmployeeDivisions, DepartmentDivisions]) {
      expect(schema.safeParse({ divisionScope: 'selected', divisionIds: [] }).success).toBe(false)
      expect(schema.safeParse({ divisionScope: 'selected', divisionIds: [projectA, projectA] }).success).toBe(false)
      expect(schema.safeParse({ divisionScope: 'all', divisionIds: [projectA] }).success).toBe(false)
    }
    expect(EmployeeDivisions.safeParse({ divisionScope: 'unspecified', divisionIds: [projectA] }).success).toBe(false)
    expect(DepartmentDivisions.safeParse({ divisionScope: 'unspecified', divisionIds: [] }).success).toBe(false)
    expect(DivisionInput.safeParse({ name: 'Проект Альфа', officeIds: [projectA, projectA] }).success).toBe(false)
    expect(OfficeStructureInput.safeParse({ address: null, divisionIds: [projectA, projectA] }).success).toBe(false)
    const upper = 'A0000000-0000-4000-8000-000000000001'
    expect(EmployeeDivisions.safeParse({ divisionScope: 'selected', divisionIds: [upper, upper.toLowerCase()] }).success).toBe(false)
  })
  it('checks department coverage separately without rewriting the person', () => {
    const person = { divisionScope: 'all' as const, divisionIds: [] }
    const department = DepartmentDivisions.parse({ divisionScope: 'selected', divisionIds: [projectC] })
    expect(departmentCoversDivision(department, projectA)).toBe(false)
    expect(matchesDepartmentDivision(department, person, projectA)).toBe(false)
    expect(matchesDepartmentDivision(department, person, projectC)).toBe(true)
    expect(matchesDepartmentDivision(department, person, null)).toBe(true)
    expect(person).toEqual({ divisionScope: 'all', divisionIds: [] })
    expect(departmentCoversDivision({ divisionScope: 'all', divisionIds: [] }, future)).toBe(true)
  })
  it('normalizes names consistently and keeps the display spelling', () => {
    expect(DivisionName.parse('  Ｔeam\u00a0 One  ')).toBe('Team One')
    expect(divisionNameKey('ＴEAM   ONE')).toBe(divisionNameKey('team one'))
    expect(DivisionName.safeParse('\u00a0 ').success).toBe(false)
    expect(DivisionName.safeParse('\u200b').success).toBe(false)
    expect(DivisionName.safeParse('Team\nOne').success).toBe(false)
    expect(normalizeDivisionIds([projectB, projectA, projectB])).toEqual([projectA, projectB])
  })
  it('keeps company tasks distinct from unspecified and validates every context/id pair', () => {
    for (const divisionScope of ['company', 'unspecified'] as const) {
      expect(TaskDivision.parse({ divisionScope, divisionId: null })).toEqual({ divisionScope, divisionId: null })
      expect(TaskDivision.safeParse({ divisionScope, divisionId: projectA }).success).toBe(false)
    }
    expect(TaskDivision.safeParse({ divisionScope: 'division', divisionId: null }).success).toBe(false)
    expect(TaskDivision.safeParse({ divisionScope: 'invalid', divisionId: null }).success).toBe(false)
    expect(taskMatchesDivision({ divisionScope: 'company', divisionId: null }, projectB)).toBe(false)
    expect(taskMatchesDivision({ divisionScope: 'company', divisionId: null }, projectB, true)).toBe(true)
    expect(taskMatchesDivision({ divisionScope: 'unspecified', divisionId: null }, projectB, true)).toBe(false)
    const context = TaskDivision.parse({ divisionScope: 'division', divisionId: projectB })
    expect(taskMatchesDivision(context, projectB)).toBe(true)
    // No responsible, department or manager is an input of this decision.
    expect(context).toEqual({ divisionScope: 'division', divisionId: projectB })
  })
})
