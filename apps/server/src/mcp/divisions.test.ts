import { describe, expect, it } from 'vitest'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('company structure in MCP, without expanding access', { timeout: 60000 }, () => {
  const mcp = useMcp()
  it('reads memberships/heads and filters named brands, then writes independent task context', async () => {
    const call = mcp.company.call
    const made = await call('o', 'POST', '/api/divisions', { name: 'Проект Бета' })
    expect(made.statusCode).toBe(201)
    const divisionId = made.json<{ id: string }>().id
    const member = await call('o', 'PATCH', `/api/users/${mcp.company.ids.e1}`, { divisionScope: 'selected', divisionIds: [divisionId] })
    expect(member.statusCode).toBe(200)
    const people = await mcp.tool('o', 'list_people', { employee_division: 'Проект Бета' })
    expect(people.isError, text(people)).toBeUndefined()
    expect(people.structuredContent?.people).toMatchObject([{ id: mcp.company.ids.e1, division_scope: 'selected', divisions: [{ id: divisionId, name: 'Проект Бета' }], headed_units: [] }])
    const headed = [] as { id: string; name: string }[]
    for (const name of ['Маркетинг MCP', 'ИТ MCP']) {
      const response = await call('o', 'POST', '/api/units', { name })
      expect(response.statusCode).toBe(201)
      headed.push(response.json<{ id: string; name: string }>())
    }
    const plan = { assignments: headed.map(unit => ({ unitId: unit.id, headUserId: mcp.company.ids.d1 })) }
    const headPreview = await call('o', 'POST', '/api/admin/structure/heads/preview', plan)
    expect(headPreview.statusCode).toBe(200)
    expect((await call('o', 'POST', '/api/admin/structure/heads/confirm', { plan, previewToken: headPreview.json<{ previewToken: string }>().previewToken })).statusCode).toBe(204)
    const head = await mcp.tool('o', 'get_person', { person: 'D1' })
    expect(head.isError, text(head)).toBeUndefined()
    expect(head.structuredContent?.person.headed_units).toEqual(expect.arrayContaining(headed.map(unit => ({ id: unit.id, name: unit.name }))))
    expect(head.structuredContent?.person.headed_units).toHaveLength(2)
    const context = await mcp.tool('o', 'get_context')
    expect(context.structuredContent?.divisions).toContainEqual({ id: divisionId, name: 'Проект Бета', archived: false, office_ids: [] })
    const created = await mcp.tool('o', 'create_task', { title: 'Контекст бренда MCP', responsible: 'E1', due_date: '2026-12-20', division_scope: 'division', division: 'Проект Бета', request_id: 'stage3-brand-task' })
    expect(created.isError, text(created)).toBeUndefined()
    const task = created.structuredContent?.task as { id: string; division_scope: string; division_id: string }
    expect(task).toMatchObject({ division_scope: 'division', division_id: divisionId })
    const office = await call('o', 'POST', '/api/offices', { name: 'Общий адрес MCP' })
    expect(office.statusCode).toBe(201)
    const officeId = office.json<{ id: string }>().id
    expect((await call('o', 'PUT', `/api/offices/${officeId}/structure`, { address: 'Примерная, 1', divisionIds: [divisionId] })).statusCode).toBe(200)
    const officesContext = await mcp.tool('o', 'get_context')
    expect(officesContext.structuredContent?.offices).toContainEqual({ id: officeId, name: 'Общий адрес MCP', address: 'Примерная, 1', division_ids: [divisionId] })
    expect(officesContext.structuredContent?.divisions).toContainEqual({ id: divisionId, name: 'Проект Бета', archived: false, office_ids: [officeId] })
    expect((await call('o', 'POST', `/api/divisions/${divisionId}/archive`, { archived: true })).statusCode).toBe(200)
    const retained = await mcp.tool('o', 'update_task', { task_id: task.id, description: 'Сохраняем архивный контекст', division_scope: 'division', division: 'Проект Бета' })
    expect(retained.isError, text(retained)).toBeUndefined()
    expect(retained.structuredContent?.task).toMatchObject({ division_scope: 'division', division_id: divisionId })
    const archivedCreate = await mcp.tool('o', 'create_task', { title: 'Нельзя новый архивный бренд', responsible: 'E1', due_date: '2026-12-20', division_scope: 'division', division: 'Проект Бета' })
    expect(archivedCreate.isError).toBe(true)
    expect((await call('o', 'POST', `/api/divisions/${divisionId}/archive`, { archived: false })).statusCode).toBe(200)
    const reassigned = await mcp.tool('o', 'update_task', { task_id: task.id, responsible: 'E2' })
    expect(reassigned.isError, text(reassigned)).toBeUndefined()
    expect(reassigned.structuredContent?.task).toMatchObject({ division_scope: 'division', division_id: divisionId })
    const common = await mcp.tool('o', 'update_task', { task_id: task.id, division_scope: 'company' })
    expect(common.isError, text(common)).toBeUndefined()
    expect(common.structuredContent?.task).toMatchObject({ division_scope: 'company', division_id: null })
    const filtered = await mcp.tool('o', 'list_tasks', { task_division: 'Проект Бета' })
    expect((filtered.structuredContent?.tasks as { id: string }[]).some(item => item.id === task.id)).toBe(false)
    const included = await mcp.tool('o', 'list_tasks', { task_division: 'Проект Бета', include_company: true })
    expect((included.structuredContent?.tasks as { id: string }[]).some(item => item.id === task.id)).toBe(true)
    const unavailable = await mcp.tool('e1', 'get_task', { task_id: task.id })
    const direct = await call('e1', 'GET', `/api/tasks/${task.id}`)
    expect(Boolean(unavailable.isError)).toBe(direct.statusCode !== 200)
    expect((await call('o', 'POST', `/api/divisions/${divisionId}/archive`, { archived: true })).statusCode).toBe(200)
    const denied = await mcp.tool('o', 'create_task', { title: 'Нельзя новый архивный бренд', responsible: 'E1', due_date: '2026-12-20', division_scope: 'division', division: 'Проект Бета' })
    expect(denied.isError).toBe(true)
  })
})
