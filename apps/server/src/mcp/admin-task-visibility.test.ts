import { beforeAll, describe, expect, it } from 'vitest'
import { makeOffice, makeUnit } from '../test/rights'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp, type ToolResult } from './test-helpers'

const rightsOf = (result: ToolResult) => {
  expect(result.isError, text(result)).toBeUndefined()
  return result.structuredContent!.rights
}

describe.skipIf(!TEST_DATABASE_URL)('MCP personal task visibility', () => {
  const mcp = useMcp()
  let unitId: string, officeId: string
  const selection = () => ({ mode: 'selected', scope: { unit_ids: [unitId], office_ids: [officeId] } })
  beforeAll(async () => {
    unitId = await makeUnit(mcp.testDb.db, 'Лаборатория')
    officeId = await makeOffice(mcp.testDb.db, 'Южный')
  })

  it('round-trips the selected audience with the website and retains it when editing another right', async () => {
    const person = mcp.company.ids.e1
    const saved = await mcp.tool('o', 'set_person_rights', { person, task_visibility: selection() })
    expect(rightsOf(saved).task_visibility).toEqual(selection())
    expect(text(saved)).toContain(`Лаборатория (id ${unitId})`)
    expect(text(saved)).toContain(`Южный (id ${officeId})`)
    const context = await mcp.tool('e1', 'get_context', { include_places: true })
    expect(context.structuredContent).toMatchObject({ sees_all_tasks: false, selected_task_scope: selection().scope })
    expect(text(context)).toContain('Выборочный доступ')
    expect(text(context)).toContain(`Южный (id ${officeId})`)
    const patch = await mcp.tool('o', 'set_person_rights', { person, rights: { invite: true } })
    expect(rightsOf(patch)).toMatchObject({ personal: { invite: true }, task_visibility: selection() })
    expect(rightsOf(await mcp.tool('m1', 'get_person_rights', { person })).task_visibility).toEqual(selection())
    const web = await mcp.company.call('o', 'GET', `/api/users/${person}/rights`)
    expect(web.statusCode).toBe(200)
    expect(web.json().taskVisibility).toEqual({ mode: 'selected', scope: { unitIds: [unitId], officeIds: [officeId] } })

    for (const [legacy, mode] of [[true, 'all'], [false, 'default'], [null, 'inherit']] as const) {
      expect(rightsOf(await mcp.tool('o', 'set_person_rights', { person, rights: { see_all_tasks: legacy } })).task_visibility).toEqual({ mode })
    }
  })

  it('rejects conflicting settings, unknown places and unauthorized reads or writes', async () => {
    const person = mcp.company.ids.e2
    expect((await mcp.tool('o', 'set_person_rights', {
      person, rights: { see_all_tasks: false }, task_visibility: selection(),
    })).structuredContent).toMatchObject({ category: 'validation' })
    expect((await mcp.tool('o', 'set_person_rights', {
      person, task_visibility: { mode: 'selected', scope: { unit_ids: [officeId], office_ids: [] } },
    })).structuredContent).toMatchObject({ category: 'validation' })
    expect((await mcp.tool('m1', 'set_person_rights', { person, task_visibility: selection() })).structuredContent)
      .toMatchObject({ category: 'forbidden' })
    expect((await mcp.tool('e3', 'get_person_rights', { person })).structuredContent).toMatchObject({ category: 'forbidden' })
    expect(rightsOf(await mcp.tool('o', 'get_person_rights', { person })).task_visibility).toEqual({ mode: 'inherit' })
    const admin = await mcp.tool('o', 'get_person_rights', { person: mcp.company.ids.adm })
    expect(rightsOf(admin)).not.toHaveProperty('task_visibility')
    expect(text(admin)).toContain('все права по статусу администратора')
  })

  it('grants read-only access to an open multi-assignee task by its selected office and revokes it when the audience changes', async () => {
    const ids = mcp.company.ids
    await mcp.tool('o', 'set_person_rights', {
      person: ids.e3, task_visibility: { mode: 'selected', scope: { unit_ids: [], office_ids: [officeId] } },
    })
    const created = await mcp.tool('m1', 'create_task', {
      title: 'Открытая задача лаборатории', due_date: TOMORROW, responsible: ids.e1, responsibles: [ids.e1, ids.e2],
      visibility: 'open', audience_offices: ['Южный'],
    })
    expect(created.isError, text(created)).toBeUndefined()
    const task_id = created.structuredContent!.task.id
    const card = await mcp.tool('e3', 'get_task', { task_id })
    expect(card.structuredContent?.task).toMatchObject({ visibility: 'open', audience_offices: ['Южный'],
      responsibles: ['E1 Тестов', 'E2 Тестов'] })
    expect(card.structuredContent?.allowed_actions).not.toContain('edit')
    const forbidden = await mcp.tool('e3', 'update_task', { task_id, title: 'Чужая правка' })
    expect(forbidden.isError).toBe(true)
    const changed = await mcp.tool('m1', 'update_task', { task_id, audience_offices: [], audience_units: ['Лаборатория'] })
    expect(changed.structuredContent?.task).toMatchObject({ audience_offices: [], audience_units: ['Лаборатория'] })
    expect((await mcp.tool('e3', 'get_task', { task_id })).structuredContent?.category).toBe('not_found')
  })
})
