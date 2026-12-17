import { CreateTaskInput, moscowParts, PING_COOLDOWN_MINUTES, type Actor } from '@task-manager/shared/model'
import { and, asc, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { dueChangeRequests, hotRequests, notifications, taskEvents, tasks } from '../db/schema'
import { apiError } from '../http/errors'
import { TaskService } from '../modules/tasks/service'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import type { Kit } from './common'
import { text, useMcp, type ToolResult } from './test-helpers'
import { refusal as refusalWithNote, sameInstant } from './tools/write-shared'

/** Working days of 2099 (far away: never overdue); the 7th is a Saturday. */
const DAY = '2099-02-03'
const NEXT_DAY = '2099-02-04'
const SATURDAY = '2099-02-07'
const MONDAY_AFTER = '2099-02-09'

const NEW_TOOLS = [
  'create_task',
  'update_task',
  'change_status',
  'accept_task',
  'decline_task',
  'cancel_task',
  'remind_task',
  'decide_due_request',
  'request_hot',
  'cancel_hot_request',
  'decide_hot_request',
]

describe('helpers of the write tools', () => {
  it('writes a service error in the common envelope and tells what was already done before it', async () => {
    const kit = { ctx: { logError: () => {} } } as unknown as Kit
    const plain = await refusalWithNote(kit, apiError(409, 'due_request_pending', { message: 'Запрос на перенос срока уже ждёт решения' }))
    expect(plain.isError).toBe(true)
    expect(plain.structuredContent).toMatchObject({ error: true, code: 'due_request_pending', category: 'conflict', retryable: false })

    const noted = await refusalWithNote(kit, apiError(403, 'forbidden', { message: 'Недостаточно прав для этого действия' }), 'Уже изменено: название.')
    expect(noted.structuredContent).toMatchObject({ code: 'forbidden', category: 'forbidden', message: 'Недостаточно прав для этого действия Уже изменено: название.' })
    expect(noted.content).toEqual([{ type: 'text', text: 'Недостаточно прав для этого действия Уже изменено: название.' }])
  })

  it('compares versions as instants, whatever the spelling, and never matches text that is no date', () => {
    expect(sameInstant('2026-10-27T16:28:58.833Z', '2026-10-27T16:28:58.833Z')).toBe(true)
    expect(sameInstant('2026-10-27T19:28:58.833+03:00', '2026-10-27T16:28:58.833Z')).toBe(true)
    expect(sameInstant('2026-10-27T16:28:58.834Z', '2026-10-27T16:28:58.833Z')).toBe(false)
    expect(sameInstant('вчера', '2026-10-27T16:28:58.833Z')).toBe(false)
  })
})

// Rights: o → d1 → m1 → e1, e2; o → d2 → m2 → e3; l2 is d1's assistant (src/test/company.ts).
describe.skipIf(!TEST_DATABASE_URL)('MCP write tools (stage 5.1, M2)', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const ids = () => mcp.company.ids
  const db = () => mcp.testDb.db

  // A person has one open hot task: start each test without any, and without open requests.
  beforeEach(async () => {
    await db().update(tasks).set({ priority: 'high' }).where(eq(tasks.priority, 'hot'))
    await db().update(hotRequests).set({ state: 'cancelled', decidedAt: new Date() }).where(eq(hotRequests.state, 'pending'))
  })

  /** A task made through the tool; fails the test when the tool refuses. */
  async function create(who: Person, args: Record<string, unknown>) {
    const result = await tool(who, 'create_task', { due_date: DAY, ...args })
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!.task as Record<string, any>
  }

  /** The structured answer of a call that must succeed. */
  async function succeed(who: Person, name: string, args: Record<string, unknown>) {
    const result = await tool(who, name, args)
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!
  }

  const row = async (id: string) => (await db().select().from(tasks).where(eq(tasks.id, id)))[0]!
  const eventsOf = (taskId: string, type: string) =>
    db().select().from(taskEvents).where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, type))).orderBy(asc(taskEvents.at))
  const acceptResult = async (who: Person, taskId: string) => {
    const submissionEventId = (await eventsOf(taskId, 'task_submitted')).at(-1)!.id
    const response = await mcp.company.call(who, 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId })
    expect(response.statusCode, response.body).toBe(200)
  }
  const letL2Observe = async (taskId: string) => {
    // L2 can see the conflict but is not a manager of e1 or e2.
    const response = await mcp.company.call('m1', 'PUT', `/api/tasks/${taskId}/observers`, { userIds: [ids().l2] })
    expect(response.statusCode, response.body).toBe(200)
  }

  const refusal = (result: ToolResult) => {
    expect(result.isError, text(result)).toBe(true)
    return result.structuredContent!
  }

  it('preserves the server result requirement through the existing completion tool', async () => {
    const made = await mcp.company.call('m1', 'POST', '/api/tasks', {
      title: 'Обязательный результат', responsibleId: ids().e1, dueDate: DAY, requireResultComment: true,
    })
    expect(made.statusCode, made.body).toBe(201)
    const taskId = made.json().id as string
    const refused = await tool('e1', 'change_status', { task_id: taskId, status: 'done', comment: 'Это причина, а не результат' })
    expect(refusal(refused)).toMatchObject({ code: 'result_required' })
    expect((await row(taskId)).status).toBe('new')
    expect(await eventsOf(taskId, 'task_completed')).toHaveLength(0)
  })

  describe('the tools as published', () => {
    it('lists all eleven with the right annotations and an output schema', async () => {
      const tools = await mcp.tools()
      const byName = (name: string) => tools.find((t) => t.name === name)!
      for (const name of NEW_TOOLS) {
        const listed = byName(name)
        expect(listed, name).toBeDefined()
        const output = listed.outputSchema as { additionalProperties: boolean; required?: string[]; properties: Record<string, unknown> }
        expect(output.additionalProperties, name).toBe(false)
        expect(output.required ?? [], name).toEqual([])
        expect(Object.keys(output.properties), name).toEqual(expect.arrayContaining(['error', 'message', 'code', 'category', 'retryable']))
        expect(listed.description, name).toMatch(/[а-яё]/i)
      }
      for (const name of ['decline_task', 'cancel_task']) expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true })
      for (const name of ['create_task', 'remind_task', 'request_hot']) {
        expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })
      }
      for (const name of ['update_task', 'change_status', 'accept_task', 'decide_due_request', 'cancel_hot_request', 'decide_hot_request']) {
        expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true })
      }
    })

    it('publishes every key of an answer, the new inputs and the null that clears the time', async () => {
      const tools = await mcp.tools()
      const byName = (name: string) => tools.find((t) => t.name === name)!
      const keys = (name: string) => Object.keys((byName(name).outputSchema as { properties: Record<string, unknown> }).properties)
      expect(keys('create_task')).toEqual(expect.arrayContaining(['task', 'subtasks', 'due_warning', 'hot_request', 'repeated']))
      expect(keys('update_task')).toEqual(expect.arrayContaining(['task', 'changed', 'due_change_requested', 'due_warning']))
      expect(keys('remind_task')).toEqual(expect.arrayContaining(['task', 'next_allowed_at']))
      expect(keys('decide_due_request')).toEqual(expect.arrayContaining(['task', 'approved', 'due_warning']))
      expect(keys('request_hot')).toEqual(expect.arrayContaining(['request', 'task']))
      expect(keys('cancel_hot_request')).toEqual(expect.arrayContaining(['task', 'request_id']))

      const update = byName('update_task').inputSchema.properties
      expect(Object.keys(update)).toEqual(
        expect.arrayContaining(['responsible', 'priority', 'replace_hot', 'requires_document', 'due_time', 'coexecutors_add', 'coexecutors_remove', 'expected_updated_at']),
      )
      expect(JSON.stringify(update.due_time.anyOf)).toContain('"type":"null"')
      expect(update.due_time.description).toMatch(/null — убрать время/)
      expect(Object.keys(byName('create_task').inputSchema.properties)).toEqual(
        expect.arrayContaining(['responsible', 'responsibles', 'visibility', 'coexecutors', 'parent_id', 'requires_document', 'replace_hot', 'ask_hot', 'hot_comment', 'request_id', 'subtasks']),
      )
      // A subtask has what the web form asks per row, and no more than twenty of them come with a task.
      const subtasks = byName('create_task').inputSchema.properties.subtasks
      expect(subtasks.maxItems).toBe(20)
      expect(Object.keys(subtasks.items.properties).sort()).toEqual([
        'audience_office_groups', 'audience_offices', 'audience_units', 'checklist', 'division', 'division_scope',
        'due_date', 'due_time', 'responsible', 'responsibles', 'title', 'visibility',
      ])
      expect(subtasks.items.required.sort()).toEqual(['due_date', 'responsible', 'title'])
      expect(subtasks.items.properties.checklist.maxItems).toBe(50)
      expect(byName('create_task').description).toMatch(/целиком или ничего/)
    })

    it('tells accepting, completing and returning to work apart, and why declining one own task is not possible', async () => {
      const tools = await mcp.tools()
      const description = (name: string) => tools.find((t) => t.name === name)!.description
      expect(description('change_status')).toMatch(/принять/)
      expect(description('change_status')).toMatch(/вернуть завершённую/)
      expect(description('change_status')).toMatch(/comment обязательна/)
      expect(description('change_status')).toMatch(/add_comment не нужен/)
      expect(description('decline_task')).toMatch(/сам себе/)
      expect(description('cancel_task')).toMatch(/причина обязательна/)
      expect(description('remind_task')).toMatch(/next_allowed_at/)
    })
  })

  describe('create_task', () => {
    it('makes a subtask with parent_id and keeps the rules of the service', async () => {
      const parent = await create('m1', { title: 'Родительская', responsible: 'e1' })
      const made = await tool('e1', 'create_task', { title: 'Подзадача', responsible: 'e2', due_date: DAY, parent_id: parent.id })
      expect(made.isError, text(made)).toBeUndefined()
      expect(made.structuredContent!.task).toMatchObject({ parent_id: parent.id, author: 'E1 Тестов', responsible: 'E2 Тестов' })
      expect(text(made)).toMatch(/^Подзадача создана/)
      expect((await row(made.structuredContent!.task.id)).parentId).toBe(parent.id)

      // One level only.
      const nested = refusal(await tool('e2', 'create_task', { title: 'Глубже', responsible: 'e2', due_date: DAY, parent_id: made.structuredContent!.task.id }))
      expect(nested).toMatchObject({ category: 'rule', field: 'parent_id' })
      expect(nested.message).toContain('одного уровня')

      // A coexecutor of the parent may not add subtasks: a refusal of rights, not a wrong field.
      const shared = await create('m1', { title: 'Общая', responsible: 'e1', coexecutors: ['e2'] })
      const byCoexecutor = refusal(await tool('e2', 'create_task', { title: 'Не моё', responsible: 'e2', due_date: DAY, parent_id: shared.id }))
      expect(byCoexecutor).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byCoexecutor.field).toBeUndefined()

      // A done parent, an unknown one, one nobody shows to this person.
      const closed = await create('m1', { title: 'Закрытая', responsible: 'e1' })
      await succeed('e1', 'change_status', { task_id: closed.id, status: 'done' })
      await acceptResult('m1', closed.id)
      expect(refusal(await tool('m1', 'create_task', { title: 'Поздно', responsible: 'e1', due_date: DAY, parent_id: closed.id }))).toMatchObject({
        category: 'rule',
        field: 'parent_id',
      })
      const secret = await create('m2', { title: 'Чужая', responsible: 'e3' })
      for (const parentId of ['не-задача', secret.id]) {
        expect(refusal(await tool('e1', 'create_task', { title: 'Мимо', responsible: 'e2', due_date: DAY, parent_id: parentId }))).toMatchObject({
          code: 'not_found',
          category: 'not_found',
          field: 'parent_id',
        })
      }
      expect((await db().select().from(tasks).where(eq(tasks.title, 'Мимо'))).length).toBe(0)
    })

    it('sets the required document while creating', async () => {
      const created = await create('m1', { title: 'С актом', responsible: 'e1', requires_document: true })
      expect(created.requires_document).toBe(true)
      expect((await row(created.id)).requiresDocument).toBe(true)
      expect((await create('m1', { title: 'Без акта', responsible: 'e1' })).requires_document).toBe(false)
    })

    describe('with subtasks', () => {
      const withSubtasks = (over: Record<string, unknown> = {}) => ({
        title: 'Подготовить отчёт',
        responsible: 'e1',
        due_date: DAY,
        subtasks: [
          { title: 'Собрать цифры', responsible: 'e2', due_date: NEXT_DAY, due_time: '10:00', checklist: ['Склад', 'Касса'] },
          { title: 'Сверстать', responsible: 'я', due_date: DAY },
        ],
        ...over,
      })
      const countOf = async (title: string) => (await db().select().from(tasks).where(eq(tasks.title, title))).length

      it('makes the subtasks with the task, puts their ids in the text, and does not repeat them with the same request_id', async () => {
        const args = withSubtasks({ request_id: 'create-subs-0001' })
        const result = await tool('m1', 'create_task', args)
        expect(result.isError, text(result)).toBeUndefined()
        const out = result.structuredContent!
        expect(out.task).toMatchObject({ title: 'Подготовить отчёт', responsible: 'E1 Тестов', author: 'M1 Тестов', parent_id: null, subtasks: { done: 0, total: 2 } })
        expect(out.due_warning).toBeNull()
        expect(out.subtasks).toHaveLength(2)
        expect(out.subtasks[0]).toMatchObject({
          title: 'Собрать цифры', parent_id: out.task.id, responsible: 'E2 Тестов', author: 'M1 Тестов', due_date: NEXT_DAY, due_time: '10:00',
          priority: 'medium', status: 'new', requires_document: false, coexecutors: [], checklist: { done: 0, total: 2 }, due_warning: null,
        })
        // «Я» is the person who asks: the subtask goes to them.
        expect(out.subtasks[1]).toMatchObject({ title: 'Сверстать', parent_id: out.task.id, responsible: 'M1 Тестов', due_date: DAY, due_time: null, due_warning: null })

        // claude.ai reads only the text: the task and every subtask with the id for the next call.
        const answer = text(result)
        expect(answer).toMatch(/^Задача создана: /)
        expect(answer).toContain(`Ссылка: https://tasks.example.test/?task=${out.task.id}`)
        expect(answer).toContain('Подзадачи созданы вместе с задачей (2):')
        expect(answer).toContain(`1. ${out.subtasks[0].id} «Собрать цифры» — E2 Тестов, срок ${NEXT_DAY} 10:00, статус: `)
        expect(answer).toContain('пунктов чек-листа: 2')
        expect(answer).toContain(`2. ${out.subtasks[1].id} «Сверстать» — M1 Тестов, срок ${DAY}, статус: `)
        expect(answer).not.toContain('нерабочий')

        const rows = await db().select().from(tasks).where(eq(tasks.parentId, out.task.id))
        expect(rows.map((r) => [r.title, r.responsibleId, r.priority]).sort()).toEqual(
          [['Собрать цифры', ids().e2, 'medium'], ['Сверстать', ids().m1, 'medium']].sort(),
        )

        // The same call again (a lost answer): the stored answer, no second task, no second pair of subtasks.
        const again = await tool('m1', 'create_task', args)
        expect(again.isError, text(again)).toBeUndefined()
        expect(again.structuredContent).toMatchObject({
          repeated: true, task: { id: out.task.id }, subtasks: [{ id: out.subtasks[0].id }, { id: out.subtasks[1].id }],
        })
        expect(text(again)).toMatch(/^Повтор запроса/)
        expect(text(again)).toContain(out.subtasks[1].id)
        expect(await countOf('Подготовить отчёт')).toBe(1)
        expect(await countOf('Собрать цифры')).toBe(1)
        expect(await countOf('Сверстать')).toBe(1)
      })

      it('gives the answer of a task without subtasks as before, and treats an empty list as none', async () => {
        const plain = await tool('m1', 'create_task', { title: 'Без подзадач', responsible: 'e1', due_date: DAY })
        expect(plain.structuredContent).not.toHaveProperty('subtasks')
        expect(text(plain)).not.toContain('Подзадачи')
        const empty = await tool('m1', 'create_task', { title: 'Пустой список', responsible: 'e1', due_date: DAY, subtasks: [] })
        expect(empty.isError, text(empty)).toBeUndefined()
        expect(empty.structuredContent).not.toHaveProperty('subtasks')
        expect(empty.structuredContent!.task).toMatchObject({ subtasks: { done: 0, total: 0 } })
      })

      it('warns about a day off for the due date of a subtask, naming the subtask, and still makes everything', async () => {
        const result = await tool('m1', 'create_task', withSubtasks({
          title: 'С выходным у подзадачи',
          subtasks: [
            { title: 'В рабочий день', responsible: 'e1', due_date: NEXT_DAY },
            { title: 'В субботу', responsible: 'e1', due_date: SATURDAY },
          ],
        }))
        expect(result.isError, text(result)).toBeUndefined()
        const out = result.structuredContent!
        expect(out.due_warning).toBeNull()
        expect(out.subtasks.map((s: { due_warning: unknown }) => s.due_warning)).toEqual([null, { due_date: SATURDAY, nearest_workday: MONDAY_AFTER }])
        expect(text(result)).toContain(`Подзадача 2: Срок выпадает на нерабочий день (выходной или праздник); ближайший рабочий — ${MONDAY_AFTER}.`)
        expect(text(result)).not.toContain('Подзадача 1: Срок')
        expect((await row(out.subtasks[1].id)).dueDate).toBe(SATURDAY)

        // The task's own day off is the unnumbered sentence, as before.
        const own = await tool('m1', 'create_task', withSubtasks({ title: 'Сама в субботу', due_date: SATURDAY }))
        expect(own.structuredContent!.due_warning).toEqual({ due_date: SATURDAY, nearest_workday: MONDAY_AFTER })
        expect(own.structuredContent!.subtasks.map((s: { due_warning: unknown }) => s.due_warning)).toEqual([null, null])
        expect(text(own)).toMatch(/\nСрок выпадает на нерабочий день/)
      })

      it('looks for the people of the subtasks as for the responsible: a typo names the row, the field and the look-alikes, and nothing is made', async () => {
        const typo = refusal(await tool('m1', 'create_task', withSubtasks({
          title: 'Не создастся',
          subtasks: [
            { title: 'Хорошая подзадача', responsible: 'e2', due_date: DAY, checklist: ['Пункт'] },
            { title: 'С опечаткой', responsible: 'Тестова', due_date: DAY },
          ],
        })))
        expect(typo).toMatchObject({ code: 'unknown_person', category: 'validation', field: 'subtasks[1].responsible', retryable: false })
        expect(typo.message).toMatch(/^Подзадача 2: Сотрудник «Тестова» не найден\. Похожие: /)
        expect(typo.candidates.length).toBeGreaterThan(0)
        expect(typo.candidates.length).toBeLessThanOrEqual(5)

        const ambiguous = refusal(await tool('m1', 'create_task', withSubtasks({
          title: 'Не создастся',
          subtasks: [{ title: 'Кто-то из Тестовых', responsible: 'Тестов', due_date: DAY }],
        })))
        expect(ambiguous).toMatchObject({ code: 'ambiguous_person', field: 'subtasks[0].responsible' })
        expect(ambiguous.message).toMatch(/^Подзадача 1: Имя «Тестов» подходит нескольким сотрудникам/)

        // Nobody may be given a subtask they could not be given a task: e1 has no one above to give one to.
        const upwards = refusal(await tool('e1', 'create_task', withSubtasks({
          title: 'Не создастся',
          responsible: 'e2',
          subtasks: [{ title: 'Хорошая подзадача', responsible: 'e1', due_date: DAY }, { title: 'Начальнику', responsible: 'm1', due_date: DAY }],
        })))
        expect(upwards).toMatchObject({ code: 'not_allowed_person', category: 'forbidden', field: 'subtasks[1].responsible' })
        expect(upwards.message).toMatch(/^Подзадача 2: /)

        expect(await countOf('Не создастся')).toBe(0)
        expect(await countOf('Хорошая подзадача')).toBe(0)
        // The key of a refused attempt is free: the corrected call with the same request_id makes everything.
        const refused = await tool('m1', 'create_task', withSubtasks({ title: 'С ключом', request_id: 'create-subs-0002', subtasks: [{ title: 'Опечатка', responsible: 'Тестова', due_date: DAY }] }))
        expect(refused.isError).toBe(true)
        const fixed = await tool('m1', 'create_task', withSubtasks({ title: 'С ключом', request_id: 'create-subs-0002', subtasks: [{ title: 'Верно', responsible: 'e2', due_date: DAY }] }))
        expect(fixed.isError, text(fixed)).toBeUndefined()
        expect(fixed.structuredContent!.repeated).toBeUndefined()
        expect(fixed.structuredContent!.subtasks).toHaveLength(1)
      })

      it('refuses subtasks together with parent_id and more than twenty, before anything is made', async () => {
        const parent = await create('m1', { title: 'Родитель', responsible: 'e1' })
        const nested = refusal(await tool('m1', 'create_task', withSubtasks({ title: 'Подзадача с подзадачами', parent_id: parent.id })))
        expect(nested).toMatchObject({ code: 'validation', category: 'validation', field: 'subtasks' })
        expect(nested.message).toContain('у подзадачи не бывает своих подзадач')
        expect(nested.message).toContain('create_task с parent_id отдельно для каждой')
        // An empty list is no subtasks, parent_id works as before.
        expect((await tool('m1', 'create_task', { title: 'Обычная подзадача', responsible: 'e1', due_date: DAY, parent_id: parent.id, subtasks: [] })).isError).toBeUndefined()

        const many = Array.from({ length: 21 }, (_, i) => ({ title: `Шаг ${i + 1}`, responsible: 'e1', due_date: DAY }))
        const tooMany = refusal(await tool('m1', 'create_task', withSubtasks({ title: 'Двадцать одна', subtasks: many })))
        expect(tooMany).toMatchObject({ code: 'validation', field: 'subtasks' })
        expect(tooMany.message).toBe('Параметр subtasks: не больше 20 элементов.')
        // A mistake inside a row is reported with the place of the row.
        const blank = refusal(await tool('m1', 'create_task', withSubtasks({ title: 'Пустая', subtasks: [{ title: 'Раз', responsible: 'e1', due_date: DAY }, { title: '  ', responsible: 'e1', due_date: DAY }] })))
        expect(blank).toMatchObject({ code: 'validation', field: 'subtasks.1.title' })
        expect(blank.message).toBe('Параметр subtasks.1.title не может быть пустым.')
        const noDue = refusal(await tool('m1', 'create_task', withSubtasks({ title: 'Пустая', subtasks: [{ title: 'Без срока', responsible: 'e1' }] })))
        expect(noDue).toMatchObject({ code: 'validation', field: 'subtasks.0.due_date' })

        for (const title of ['Подзадача с подзадачами', 'Двадцать одна', 'Пустая', 'Шаг 1']) expect(await countOf(title), title).toBe(0)
      })

      it('makes the twenty subtasks of the limit', async () => {
        const twenty = Array.from({ length: 20 }, (_, i) => ({ title: `Этап ${i + 1}`, responsible: i % 2 === 0 ? 'e1' : 'e2', due_date: DAY }))
        const result = await tool('m1', 'create_task', withSubtasks({ title: 'Большой план', subtasks: twenty }))
        expect(result.isError, text(result)).toBeUndefined()
        expect(result.structuredContent!.subtasks.map((s: { title: string }) => s.title)).toEqual(twenty.map((s) => s.title))
        expect(result.structuredContent!.task.subtasks).toEqual({ done: 0, total: 20 })
        expect(text(result)).toContain('Подзадачи созданы вместе с задачей (20):')
      })
    })

    it('does not repeat a creation with the same request_id', async () => {
      const args = { title: 'Один раз', responsible: 'e1', due_date: DAY, request_id: 'create-key-0001' }
      const first = await tool('m1', 'create_task', args)
      const again = await tool('m1', 'create_task', args)
      expect(again.isError, text(again)).toBeUndefined()
      expect(again.structuredContent).toMatchObject({ repeated: true, task: { id: first.structuredContent!.task.id }, due_warning: null })
      expect(text(again)).toMatch(/^Повтор запроса/)
      expect(await db().select().from(tasks).where(eq(tasks.title, 'Один раз'))).toHaveLength(1)

      // Another person's key is their own; a refused attempt keeps nothing, so the key works once the problem is gone.
      expect((await tool('e1', 'create_task', { ...args, responsible: 'я' })).structuredContent!.repeated).toBeUndefined()
      const refused = await tool('m1', 'create_task', { title: 'С ошибкой', responsible: 'Зорро', due_date: DAY, request_id: 'create-key-0002' })
      expect(refused.structuredContent!.code).toBe('unknown_person')
      const fixed = await tool('m1', 'create_task', { title: 'С ошибкой', responsible: 'e1', due_date: DAY, request_id: 'create-key-0002' })
      expect(fixed.isError).toBeUndefined()
      expect(fixed.structuredContent!.repeated).toBeUndefined()
    })

    it('warns about a due date on a holiday or a weekend and still makes the task', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(new Date('2026-11-03T12:00:00+03:00'))
        const holiday = await tool('m1', 'create_task', { title: 'В праздник', responsible: 'e1', due_date: '2026-11-04' })
        expect(holiday.isError, text(holiday)).toBeUndefined()
        expect(holiday.structuredContent!.due_warning).toEqual({ due_date: '2026-11-04', nearest_workday: '2026-11-05' })
        expect(text(holiday)).toContain('Срок выпадает на нерабочий день (выходной или праздник); ближайший рабочий — 2026-11-05.')
        expect((await row(holiday.structuredContent!.task.id)).dueDate).toBe('2026-11-04')

        const weekend = await tool('m1', 'create_task', { title: 'В субботу', responsible: 'e1', due_date: '2026-11-07' })
        expect(weekend.structuredContent!.due_warning).toEqual({ due_date: '2026-11-07', nearest_workday: '2026-11-09' })

        const workday = await tool('m1', 'create_task', { title: 'В четверг', responsible: 'e1', due_date: '2026-11-05' })
        expect(workday.structuredContent!.due_warning).toBeNull()
        expect(text(workday)).not.toContain('нерабочий')
      } finally {
        vi.useRealTimers()
      }
    })

    it('puts a hot task in place of another one only when asked to, and explains the options', async () => {
      const holder = await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      const refused = refusal(await tool('m1', 'create_task', { title: 'Тоже горит', responsible: 'e1', due_date: DAY, priority: 'hot' }))
      expect(refused).toMatchObject({
        code: 'hot_limit',
        category: 'conflict',
        field: 'priority',
        details: { conflicting_task_id: holder.id, conflicting_task_title: 'Горит у e1', conflicting_task_author_id: ids().m1, can_replace: true },
      })
      expect(refused.message).toContain('replace_hot=true')
      expect(await db().select().from(tasks).where(eq(tasks.title, 'Тоже горит'))).toHaveLength(0)

      const replaced = await tool('m1', 'create_task', { title: 'Тоже горит', responsible: 'e1', due_date: DAY, priority: 'hot', replace_hot: true })
      expect(replaced.isError, text(replaced)).toBeUndefined()
      expect(replaced.structuredContent!.task.priority).toBe('hot')
      expect(text(replaced)).toContain('Горящая задача «Горит у e1» теперь «Высокий»')
      expect((await row(holder.id)).priority).toBe('high')

      // Another author can see the task but cannot replace it.
      await letL2Observe(replaced.structuredContent!.task.id)
      const otherArgs = { title: 'Срочно от l2', responsible: 'e1', due_date: DAY, priority: 'hot' }
      const other = refusal(await tool('l2', 'create_task', otherArgs))
      expect(other).toMatchObject({ code: 'hot_limit', details: { can_replace: false, conflicting_task_title: 'Тоже горит' } })
      expect(other.message).toContain('ask_hot=true')
      const forced = refusal(await tool('l2', 'create_task', { ...otherArgs, replace_hot: true }))
      expect(forced).toMatchObject({ code: 'forbidden', category: 'forbidden' })
    })

    it('lets the manager of all responsibles replace another author’s hot task only after confirmation', async () => {
      const team = { responsible: 'e1', responsibles: ['E1 Тестов', 'E2 Тестов'], priority: 'hot' }
      const holder = await create('m1', { title: 'Горит у команды', ...team })
      const args = { title: 'Срочно от руководителя команды', due_date: DAY, ...team }
      const refused = refusal(await tool('d1', 'create_task', args))
      expect(refused).toMatchObject({
        code: 'hot_limit',
        details: { conflicting_task_id: holder.id, conflicting_task_author_id: ids().m1, can_replace: true },
      })
      expect(refused.message).toContain('replace_hot=true')
      expect(refused.message).toContain(`replace_hot_task_id=${holder.id}`)
      expect(refused.message).not.toContain('ask_hot')
      const unnecessaryRequest = refusal(await tool('d1', 'create_task', { ...args, ask_hot: true }))
      expect(unnecessaryRequest).toMatchObject({ code: 'hot_limit', details: { can_replace: true } })
      const unconfirmed = refusal(await tool('d1', 'create_task', { ...args, replace_hot: true }))
      expect(unconfirmed).toMatchObject({ code: 'validation', field: 'replace_hot_task_id' })
      expect(await db().select().from(tasks).where(eq(tasks.title, args.title))).toHaveLength(0)
      expect((await row(holder.id)).priority).toBe('hot')

      const replaced = await succeed('d1', 'create_task', { ...args, replace_hot: true, replace_hot_task_id: holder.id })
      expect(replaced.task).toMatchObject({ priority: 'hot', author: 'D1 Тестов', responsibles: team.responsibles })
      expect((await row(holder.id)).priority).toBe('high')
    })
  })

  describe('create_task: «Горит» in one call (ask_hot)', () => {
    const asking = (over: Record<string, unknown> = {}) => ({
      title: 'Срочно от l2',
      responsible: 'e1',
      due_date: DAY,
      priority: 'hot',
      ask_hot: true,
      hot_comment: 'Клиент ждёт',
      request_id: 'ask-hot-0001',
      ...over,
    })

    const pending = () => db().select().from(hotRequests).where(eq(hotRequests.state, 'pending'))

    it('makes a «Высокий» task and asks the author of the other hot task, in one call', async () => {
      const holder = await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      await letL2Observe(holder.id)
      const result = await tool('l2', 'create_task', asking())
      expect(result.isError, text(result)).toBeUndefined()
      const out = result.structuredContent!
      expect(out.task).toMatchObject({ title: 'Срочно от l2', priority: 'high', responsible: 'E1 Тестов', author: 'L2 Тестов' })
      expect(out.hot_request).toMatchObject({
        task_id: out.task.id,
        task_title: 'Срочно от l2',
        holder_task_id: holder.id,
        holder_task_title: 'Горит у e1',
        requested_by: 'L2 Тестов',
        comment: 'Клиент ждёт',
        state: 'pending',
      })
      expect(text(result)).toContain('Запрос «Горит» по задаче «Срочно от l2» отправлен')
      expect(text(result)).toContain(`id запроса ${out.hot_request.id}`)
      expect(text(result)).toContain(`Ссылка: https://tasks.example.test/?task=${out.task.id}`)
      expect(await row(holder.id)).toMatchObject({ priority: 'hot' })
      const [pending] = await db().select().from(hotRequests).where(eq(hotRequests.taskId, out.task.id))
      expect(pending).toMatchObject({ state: 'pending', requestedBy: ids().l2, holderTaskId: holder.id, comment: 'Клиент ждёт' })

      // The same call again (a lost answer): the stored result, no second task, no second request.
      const again = await tool('l2', 'create_task', asking())
      expect(again.structuredContent).toMatchObject({ repeated: true, task: { id: out.task.id }, hot_request: { id: out.hot_request.id } })
      expect(await db().select().from(tasks).where(eq(tasks.title, 'Срочно от l2'))).toHaveLength(1)
      expect(await db().select().from(hotRequests).where(eq(hotRequests.taskId, out.task.id))).toHaveLength(1)

      // The author of the hot task gives way: the new task becomes «Горит».
      const gave = await succeed('m1', 'decide_hot_request', { task_id: holder.id, approve: true })
      expect(gave.request).toMatchObject({ id: out.hot_request.id, state: 'approved' })
      expect((await row(out.task.id)).priority).toBe('hot')
      expect((await row(holder.id)).priority).toBe('high')
    })

    it('makes the subtasks along with the «Высокий» task: the refused first attempt left nothing behind', async () => {
      const holder = await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      await letL2Observe(holder.id)
      const subtasks = [
        { title: 'Часть первая', responsible: 'e1', due_date: DAY, checklist: ['Раз'] },
        { title: 'Часть вторая', responsible: 'e2', due_date: DAY },
      ]
      const result = await tool('l2', 'create_task', asking({ title: 'Срочно с частями', request_id: 'ask-hot-subs-1', subtasks }))
      expect(result.isError, text(result)).toBeUndefined()
      const out = result.structuredContent!
      expect(out.task).toMatchObject({ title: 'Срочно с частями', priority: 'high', subtasks: { done: 0, total: 2 } })
      expect(out.subtasks.map((s: { title: string; parent_id: string }) => [s.title, s.parent_id])).toEqual([
        ['Часть первая', out.task.id],
        ['Часть вторая', out.task.id],
      ])
      expect(out.hot_request).toMatchObject({ task_id: out.task.id, holder_task_id: holder.id, state: 'pending' })
      for (const title of ['Срочно с частями', 'Часть первая', 'Часть вторая']) {
        expect(await db().select().from(tasks).where(eq(tasks.title, title)), title).toHaveLength(1)
      }
      for (const sub of out.subtasks) expect(text(result)).toContain(sub.id)
    })

    it('asks for nothing when «Горит» is free, and leaves the question of replacing to whoever may replace', async () => {
      const free = await tool('d1', 'create_task', asking({ title: 'Свободный слот', responsible: 'e2', request_id: undefined, hot_comment: undefined }))
      expect(free.isError, text(free)).toBeUndefined()
      expect(free.structuredContent).toMatchObject({ task: { priority: 'hot' }, hot_request: null })

      // The slot of e1 is taken by m1's own task: m1 may replace it, so the answer is the question about replacing, not a request.
      const holder = await create('m1', { title: 'Своя горящая', responsible: 'e1', priority: 'hot' })
      const refused = refusal(await tool('m1', 'create_task', asking({ title: 'Ещё одна горящая', request_id: undefined, hot_comment: undefined })))
      expect(refused).toMatchObject({ code: 'hot_limit', details: { can_replace: true, conflicting_task_id: holder.id } })
      expect(refused.message).toContain('replace_hot=true')
      expect(await db().select().from(tasks).where(eq(tasks.title, 'Ещё одна горящая'))).toHaveLength(0)
      expect(await pending()).toHaveLength(0)
    })

    it('refuses a wrong mix of arguments before anything is made', async () => {
      await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      const wrong: [Record<string, unknown>, string][] = [
        [asking({ priority: 'high' }), 'ask_hot'],
        [asking({ priority: undefined }), 'ask_hot'],
        [asking({ replace_hot: true }), 'ask_hot'],
        [asking({ ask_hot: undefined }), 'hot_comment'],
        [asking({ ask_hot: false }), 'hot_comment'],
      ]
      for (const [args, field] of wrong) {
        expect(refusal(await tool('d1', 'create_task', { ...args, title: 'Не должна появиться', request_id: undefined })), JSON.stringify(args)).toMatchObject({ code: 'validation', field })
      }
      expect(await db().select().from(tasks).where(eq(tasks.title, 'Не должна появиться'))).toHaveLength(0)
      expect(await pending()).toHaveLength(0)
    })

    it('stays a success when the request does not go through: the task exists, a repeat makes no second one', async () => {
      await create('m1', { title: 'Горит у e1', responsible: 'e1', priority: 'hot' })
      const spy = vi.spyOn(TaskService.prototype, 'requestHot').mockRejectedValueOnce(apiError(400, 'validation', { message: 'Просить не нужно: у ответственного нет горящей задачи' }))
      try {
        const result = await tool('l2', 'create_task', asking({ title: 'Запрос не пройдёт', request_id: 'ask-hot-fail-1' }))
        expect(result.isError, text(result)).toBeUndefined()
        expect(result.structuredContent).toMatchObject({ task: { title: 'Запрос не пройдёт', priority: 'high' }, hot_request: null })
        expect(text(result)).toContain('Запрос «Горит» не отправлен: Просить не нужно')
        expect(text(result)).toContain('второй раз её не создавайте')
        expect(await pending()).toHaveLength(0)

        const again = await tool('l2', 'create_task', asking({ title: 'Запрос не пройдёт', request_id: 'ask-hot-fail-1' }))
        expect(again.structuredContent).toMatchObject({ repeated: true, hot_request: null, task: { id: result.structuredContent!.task.id } })
        expect(await db().select().from(tasks).where(eq(tasks.title, 'Запрос не пройдёт'))).toHaveLength(1)
      } finally {
        spy.mockRestore()
      }

      // An unexpected failure of the second step is the same: the answer is ok, the cause goes to the log.
      const broken = vi.spyOn(TaskService.prototype, 'requestHot').mockRejectedValueOnce(new Error('boom'))
      try {
        const result = await tool('l2', 'create_task', asking({ title: 'Срочно от l2 (2)', request_id: 'ask-hot-fail-2' }))
        expect(result.isError, text(result)).toBeUndefined()
        expect(result.structuredContent).toMatchObject({ task: { priority: 'high' }, hot_request: null })
        expect(text(result)).toContain('не отправлен')
        expect(text(result)).not.toContain('boom')
      } finally {
        broken.mockRestore()
      }
    })

    it('publishes the new arguments with a word for the assistant, and the request in the answer', async () => {
      const create = (await mcp.tools()).find((t) => t.name === 'create_task')!
      expect(create.description).toContain('ask_hot=true')
      expect(create.inputSchema.properties.ask_hot.description).toMatch(/priority=hot/)
      expect(create.inputSchema.properties.hot_comment.maxLength).toBe(1000)
      const output = create.outputSchema as { properties: Record<string, { anyOf?: unknown[] }> }
      expect(JSON.stringify(output.properties.hot_request.anyOf)).toContain('"type":"null"')
      const requestHot = (await mcp.tools()).find((t) => t.name === 'request_hot')!
      expect(requestHot.description).toContain('ask_hot=true')
    })
  })

  describe('update_task: who answers for the task', () => {
    it('changes the responsible within the rights of the person and starts acceptance over', async () => {
      const task = await create('m1', { title: 'Передать смену', responsible: 'e1' })
      await succeed('e1', 'accept_task', { task_id: task.id })

      const moved = await tool('m1', 'update_task', { task_id: task.id, responsible: 'e2' })
      expect(moved.isError, text(moved)).toBeUndefined()
      expect(moved.structuredContent).toMatchObject({
        changed: ['responsible'],
        due_change_requested: false,
        due_warning: null,
        task: { responsible: 'E2 Тестов', status: 'new' },
      })
      expect(text(moved)).toContain('Принятие сброшено')
      const [event] = await eventsOf(task.id, 'task_updated')
      expect(event!.payload).toMatchObject({ changes: { responsibleId: { from: ids().e1, to: ids().e2 } }, via: 'нейросеть' })

      // The responsible who is not the author does not hand the task over, whatever the target.
      const byResponsible = refusal(await tool('e2', 'update_task', { task_id: task.id, responsible: 'e1' }))
      expect(byResponsible).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byResponsible.message).toContain('постановщик')
      expect((await row(task.id)).responsibleId).toBe(ids().e2)
    })

    it('does not let a rank-and-file author hand a task upwards, but sideways is fine; the owner may do anything', async () => {
      const own = await create('e1', { title: 'Своя', responsible: 'я' })
      for (const person of ['M1', 'D1', 'O']) {
        const result = refusal(await tool('e1', 'update_task', { task_id: own.id, responsible: person }))
        expect(result, person).toMatchObject({ code: 'not_allowed_person', category: 'forbidden', field: 'responsible' })
      }
      expect((await row(own.id)).responsibleId).toBe(ids().e1)
      expect((await succeed('e1', 'update_task', { task_id: own.id, responsible: 'e2' })).task.responsible).toBe('E2 Тестов')

      const task = await create('o', { title: 'От собственника', responsible: 'e1' })
      expect((await succeed('o', 'update_task', { task_id: task.id, responsible: 'D1' })).task.responsible).toBe('D1 Тестов')
    })

    it('answers an unknown or ambiguous responsible with a short choice and changes nothing', async () => {
      const task = await create('m1', { title: 'Кому', responsible: 'e1' })
      expect(refusal(await tool('m1', 'update_task', { task_id: task.id, responsible: 'Зорро', title: 'Не должно' }))).toMatchObject({
        code: 'unknown_person',
        field: 'responsible',
      })
      const ambiguous = refusal(await tool('m1', 'update_task', { task_id: task.id, responsible: 'Тестов' }))
      expect(ambiguous.code).toBe('ambiguous_person')
      expect(ambiguous.candidates.length).toBeLessThanOrEqual(5)
      expect(await row(task.id)).toMatchObject({ title: 'Кому', responsibleId: ids().e1 })
    })
  })

  describe('update_task: priority and «Горит»', () => {
    it('replaces the hot task of the same author when asked to and records it in the history of the other one', async () => {
      const holder = await create('m1', { title: 'Горящая', responsible: 'e1', priority: 'hot' })
      const other = await create('m1', { title: 'Вторая', responsible: 'e1' })

      const refused = refusal(await tool('m1', 'update_task', { task_id: other.id, priority: 'hot' }))
      expect(refused).toMatchObject({
        code: 'hot_limit',
        category: 'conflict',
        field: 'priority',
        retryable: false,
        details: { conflicting_task_id: holder.id, conflicting_task_title: 'Горящая', conflicting_task_author_id: ids().m1, can_replace: true },
      })
      expect(refused.message).toContain('replace_hot=true')
      expect((await row(other.id)).priority).toBe('medium')

      const replaced = await tool('m1', 'update_task', { task_id: other.id, priority: 'hot', replace_hot: true })
      expect(replaced.isError, text(replaced)).toBeUndefined()
      expect(replaced.structuredContent).toMatchObject({ changed: ['priority'], task: { priority: 'hot' } })
      expect(text(replaced)).toContain('Горящая задача «Горящая» теперь «Высокий»')
      expect((await row(holder.id)).priority).toBe('high')
      const [lowered] = await eventsOf(holder.id, 'task_updated')
      expect(lowered!.payload).toMatchObject({ changes: { priority: { from: 'hot', to: 'high' } }, replacedForTitle: 'Вторая' })

      // An ordinary priority: low, and replace_hot does nothing without a conflict.
      const low = await succeed('m1', 'update_task', { task_id: holder.id, priority: 'low', replace_hot: true })
      expect(low).toMatchObject({ changed: ['priority'], task: { priority: 'low' } })
      expect(text(await tool('m1', 'update_task', { task_id: holder.id, priority: 'low' }))).toContain('Изменять нечего')
    })

    it('names the responsible as the cause when a hot task is handed to someone who has a hot one', async () => {
      const moving = await create('m1', { title: 'Горящая переезжает', responsible: 'e1', priority: 'hot' })
      const theirs = await create('m1', { title: 'Горящая у e2', responsible: 'e2', priority: 'hot' })
      const refused = refusal(await tool('m1', 'update_task', { task_id: moving.id, responsible: 'e2' }))
      expect(refused).toMatchObject({ code: 'hot_limit', field: 'responsible', details: { conflicting_task_id: theirs.id, can_replace: true } })
      expect(refused.message).toContain('E2 Тестов')
      expect((await row(moving.id)).responsibleId).toBe(ids().e1)

      const moved = await succeed('m1', 'update_task', { task_id: moving.id, responsible: 'e2', replace_hot: true })
      expect(moved.task).toMatchObject({ responsible: 'E2 Тестов', priority: 'hot' })
      expect((await row(theirs.id)).priority).toBe('high')
    })

    it('sends another author to request_hot and keeps replace_hot for the author of the hot task and the owner', async () => {
      const holder = await create('m1', { title: 'Чужая горящая', responsible: 'e1', priority: 'hot' })
      await letL2Observe(holder.id)
      const mine = await create('l2', { title: 'Моя срочная', responsible: 'e1' })

      const refused = refusal(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot' }))
      expect(refused).toMatchObject({
        code: 'hot_limit',
        details: { can_replace: false, conflicting_task_id: holder.id, conflicting_task_author_id: ids().m1 },
      })
      expect(refused.message).toContain('request_hot')
      expect(refused.message).toContain('M1 Тестов')

      const forced = refusal(await tool('l2', 'update_task', { task_id: mine.id, priority: 'hot', replace_hot: true }))
      expect(forced).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(forced.message).toContain('постановщик')
      expect(await row(holder.id)).toMatchObject({ priority: 'hot' })
      expect(await row(mine.id)).toMatchObject({ priority: 'medium' })

      // The owner replaces at once.
      const byOwner = await succeed('o', 'update_task', { task_id: mine.id, priority: 'hot', replace_hot: true })
      expect(byOwner.task.priority).toBe('hot')
      expect((await row(holder.id)).priority).toBe('high')
    })

    it('keeps «Горит» and the priority with the author and the owner', async () => {
      const task = await create('m1', { title: 'Приоритет', responsible: 'e1' })
      const byResponsible = refusal(await tool('e1', 'update_task', { task_id: task.id, priority: 'hot' }))
      expect(byResponsible).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byResponsible.message).toContain('меняет только постановщик')
      expect(refusal(await tool('e1', 'update_task', { task_id: task.id, priority: 'low' })).code).toBe('forbidden')
      expect((await row(task.id)).priority).toBe('medium')
    })

    it('asks for «Горит» from the author of the hot task, who gives way or keeps his own', async () => {
      const holder = await create('m1', { title: 'Отчёт', responsible: 'e1', priority: 'hot' })
      await letL2Observe(holder.id)
      const asking = await create('l2', { title: 'Ремонт', responsible: 'e1', priority: 'high' })

      const asked = await tool('l2', 'request_hot', { task_id: asking.id, comment: 'Клиент ждёт' })
      expect(asked.isError, text(asked)).toBeUndefined()
      expect(asked.structuredContent!.request).toMatchObject({
        task_id: asking.id,
        task_title: 'Ремонт',
        holder_task_id: holder.id,
        holder_task_title: 'Отчёт',
        requested_by: 'L2 Тестов',
        comment: 'Клиент ждёт',
        state: 'pending',
        decided_by: null,
      })
      expect(asked.structuredContent!.task.priority).toBe('high')
      expect(text(asked)).toContain('M1 Тестов')
      const [pending] = await db().select().from(hotRequests).where(eq(hotRequests.taskId, asking.id))
      expect(pending).toMatchObject({ state: 'pending', requestedBy: ids().l2, holderTaskId: holder.id })

      // A second request for the same task waits already.
      expect(refusal(await tool('l2', 'request_hot', { task_id: asking.id })).category).toBe('conflict')

      // Only the author of the hot task (or the owner) answers.
      expect(refusal(await tool('l2', 'decide_hot_request', { task_id: holder.id, approve: true })).code).toBe('forbidden')
      expect(refusal(await tool('e1', 'decide_hot_request', { task_id: holder.id, approve: true })).code).toBe('forbidden')

      const gave = await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true, comment: 'Берите' })
      expect(gave.isError, text(gave)).toBeUndefined()
      expect(gave.structuredContent).toMatchObject({
        request: { id: pending!.id, state: 'approved', decided_by: 'M1 Тестов', decision_comment: 'Берите' },
        task: { id: holder.id, priority: 'high' },
      })
      expect((await row(asking.id)).priority).toBe('hot')
      expect((await row(holder.id)).priority).toBe('high')

      // Nothing waits any more.
      expect(refusal(await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true })).code).toBe('not_found')
    })

    it('keeps the hot task of the answering author when he keeps his own; the asking one turns «Высокий»', async () => {
      const holder = await create('m1', { title: 'Моя горящая', responsible: 'e1', priority: 'hot' })
      const asking = await create('l2', { title: 'Просящая', responsible: 'e1' })
      await succeed('l2', 'request_hot', { task_id: asking.id })

      const kept = await succeed('m1', 'decide_hot_request', { task_id: holder.id, approve: false, comment: 'Моя важнее' })
      expect(kept.request).toMatchObject({ state: 'rejected', decision_comment: 'Моя важнее' })
      expect(kept.task.priority).toBe('hot')
      expect((await row(asking.id)).priority).toBe('high')
      expect((await row(holder.id)).priority).toBe('hot')
    })

    it('lets the owner answer a request instead of the author of the hot task', async () => {
      const holder = await create('m1', { title: 'Горит у e1 (м1)', responsible: 'e1', priority: 'hot' })
      const asking = await create('l2', { title: 'Просит l2', responsible: 'e1' })
      await succeed('l2', 'request_hot', { task_id: asking.id })
      const answered = await succeed('o', 'decide_hot_request', { task_id: holder.id, approve: true })
      expect(answered.request).toMatchObject({ state: 'approved', decided_by: 'O Тестов' })
      expect((await row(asking.id)).priority).toBe('hot')
    })

    it('works with a hot task of another branch that the asker does not see', async () => {
      const holder = await create('m2', { title: 'Горит во втором отделе', responsible: 'e3', priority: 'hot' })
      // m1 may give a task to e3, but sees nothing of m2's: the answer names the author, not the title.
      const refused = refusal(await tool('m1', 'create_task', { title: 'Тоже срочно', responsible: 'e3', due_date: DAY, priority: 'hot' }))
      expect(refused).toMatchObject({ code: 'hot_limit', details: { conflicting_task_id: holder.id, conflicting_task_author_id: ids().m2, can_replace: false } })
      expect(refused.details.conflicting_task_title).toBeUndefined()
      expect(refused.message).toContain('M2 Тестов')
      expect(refused.message).not.toContain('Горит во втором отделе')
      expect(refused.message).toContain('ask_hot=true')

      // The suggested way for a task that exists: make it «Высокий» and ask the author of the hot one.
      const mine = await create('m1', { title: 'Тоже срочно', responsible: 'e3', priority: 'high' })
      const asked = await tool('m1', 'request_hot', { task_id: mine.id, comment: 'Заказчик ждёт' })
      expect(asked.isError, text(asked)).toBeUndefined()
      // Sending the request does not grant access to the other department's task.
      expect(asked.structuredContent!.request).toMatchObject({ holder_task_id: holder.id, holder_task_title: 'Недоступная задача' })
      expect(JSON.stringify(asked)).not.toContain('Горит во втором отделе')
      expect(text(asked)).toContain('постановщик горящей задачи')
      expect(text(asked)).not.toContain('M2 Тестов')

      // The author of the hot task answers about a task of another branch that he does not see either.
      const gave = await tool('m2', 'decide_hot_request', { task_id: holder.id, approve: false })
      expect(gave.isError, text(gave)).toBeUndefined()
      expect((await row(mine.id)).priority).toBe('high')
      expect((await row(holder.id)).priority).toBe('hot')
    })

    it('takes a request back and says when there is nothing to take back', async () => {
      const holder = await create('m1', { title: 'Горящая', responsible: 'e1', priority: 'hot' })
      const asking = await create('l2', { title: 'Просящая', responsible: 'e1' })
      expect(refusal(await tool('l2', 'cancel_hot_request', { task_id: asking.id })).code).toBe('not_found')
      const asked = await succeed('l2', 'request_hot', { task_id: asking.id })

      // Not the asker's to take back.
      expect(refusal(await tool('m1', 'cancel_hot_request', { task_id: asking.id })).code).toBe('not_found')
      const back = await tool('l2', 'cancel_hot_request', { task_id: asking.id })
      expect(back.isError, text(back)).toBeUndefined()
      expect(back.structuredContent).toMatchObject({ request_id: asked.request.id, task: { id: asking.id } })
      expect((await db().select().from(hotRequests).where(eq(hotRequests.id, asked.request.id)))[0]).toMatchObject({ state: 'cancelled', decidedBy: null })
      expect((await row(holder.id)).priority).toBe('hot')
      expect(refusal(await tool('l2', 'cancel_hot_request', { task_id: asking.id })).code).toBe('not_found')
    })

    it('asks which request to answer when there are several, and closes the others when one is approved', async () => {
      const holder = await create('m1', { title: 'Одна на всех', responsible: 'e1', priority: 'hot' })
      const first = await create('m2', { title: 'Первая просьба', responsible: 'e1' })
      const second = await create('l2', { title: 'Вторая просьба', responsible: 'e1' })
      const askedFirst = await succeed('m2', 'request_hot', { task_id: first.id })
      const askedSecond = await succeed('l2', 'request_hot', { task_id: second.id })

      const unclear = refusal(await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true }))
      expect(unclear).toMatchObject({ code: 'ambiguous_request', field: 'hot_request_id' })
      expect(unclear.details.requests.map((r: { id: string }) => r.id).sort()).toEqual([askedFirst.request.id, askedSecond.request.id].sort())
      expect(unclear.message).toContain('Первая просьба')
      expect(unclear.message).toContain('Вторая просьба')
      expect(refusal(await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true, hot_request_id: 'нет-такого' })).code).toBe('not_found')

      const chosen = await tool('m1', 'decide_hot_request', { task_id: holder.id, approve: true, hot_request_id: askedSecond.request.id })
      expect(chosen.isError, text(chosen)).toBeUndefined()
      expect((await row(second.id)).priority).toBe('hot')
      expect((await db().select().from(hotRequests).where(eq(hotRequests.id, askedFirst.request.id)))[0]!.state).toBe('cancelled')
    })

    it('explains why a request is not needed or not possible', async () => {
      const own = await create('m1', { title: 'Горящая м1', responsible: 'e1', priority: 'hot' })
      const mine = await create('m1', { title: 'Ещё одна м1', responsible: 'e1' })
      // The author of the hot task replaces it himself.
      const notNeeded = refusal(await tool('m1', 'request_hot', { task_id: mine.id }))
      expect(notNeeded).toMatchObject({ category: 'rule' })
      expect(notNeeded.message).toContain('update_task')
      expect(notNeeded.message).toContain('replace_hot=true')

      // Nothing hot at the responsible.
      const free = await create('m1', { title: 'Свободный e2', responsible: 'e2' })
      expect(refusal(await tool('m1', 'request_hot', { task_id: free.id })).category).toBe('rule')

      // Not the author of the task, a task that already burns, a finished one.
      expect(refusal(await tool('e1', 'request_hot', { task_id: mine.id })).code).toBe('forbidden')
      expect(refusal(await tool('m1', 'request_hot', { task_id: own.id })).message).toContain('уже горит')
      await succeed('e2', 'change_status', { task_id: free.id, status: 'done' })
      await acceptResult('m1', free.id)
      expect(refusal(await tool('m1', 'request_hot', { task_id: free.id })).category).toBe('rule')

      // The asking task itself is not the place to answer.
      const asking = await create('l2', { title: 'Просящая', responsible: 'e1' })
      await succeed('l2', 'request_hot', { task_id: asking.id })
      const wrongTask = refusal(await tool('l2', 'decide_hot_request', { task_id: asking.id, approve: true }))
      expect(wrongTask.code).toBe('not_found')
      expect(wrongTask.message).toContain('cancel_hot_request')
    })
  })

  describe('update_task: dates', () => {
    it('clears the time and leaves the date alone with due_time null', async () => {
      const task = await create('m1', { title: 'Время', responsible: 'e1', due_time: '15:30' })
      expect(task.due_time).toBe('15:30')

      const cleared = await tool('m1', 'update_task', { task_id: task.id, due_time: null })
      expect(cleared.isError, text(cleared)).toBeUndefined()
      expect(cleared.structuredContent).toMatchObject({ changed: ['due_time'], due_warning: null, task: { due_date: DAY, due_time: null } })
      expect(text(cleared)).toContain('время срока убрано')
      expect(await row(task.id)).toMatchObject({ dueDate: DAY, dueTime: null })
      const [event] = await eventsOf(task.id, 'due_changed')
      expect(event!.payload).toMatchObject({ from: { dueDate: DAY, dueTime: '15:30' }, to: { dueDate: DAY, dueTime: null } })

      // No field: the time stays. A time: set. Null on an empty time: nothing to change.
      expect((await succeed('m1', 'update_task', { task_id: task.id, due_time: '10:00' })).task.due_time).toBe('10:00')
      expect((await succeed('m1', 'update_task', { task_id: task.id, title: 'Время (правка)' })).task).toMatchObject({ due_date: DAY, due_time: '10:00' })
      await succeed('m1', 'update_task', { task_id: task.id, due_time: null })
      expect(text(await tool('m1', 'update_task', { task_id: task.id, due_time: null }))).toContain('Изменять нечего')
    })

    it('moves the date and the time together or apart, and leaves the rest as it was', async () => {
      const task = await create('m1', { title: 'Срок', responsible: 'e1', due_time: '09:00', description: 'Подробности' })
      const moved = await succeed('m1', 'update_task', { task_id: task.id, due_date: NEXT_DAY })
      expect(moved).toMatchObject({ changed: ['due_date'], task: { due_date: NEXT_DAY, due_time: '09:00', description: 'Подробности', title: 'Срок' } })
      const both = await succeed('m1', 'update_task', { task_id: task.id, due_date: DAY, due_time: '18:00' })
      expect(both.changed).toEqual(['due_date', 'due_time'])
      expect(both.task).toMatchObject({ due_date: DAY, due_time: '18:00' })
      // An empty description clears it.
      expect((await succeed('m1', 'update_task', { task_id: task.id, description: '' })).task.description).toBe('')
      expect(text(await tool('m1', 'update_task', { task_id: task.id }))).toContain('Изменять нечего')
    })

    it('warns when the new date is a day off', async () => {
      const task = await create('m1', { title: 'К выходным', responsible: 'e1' })
      const weekend = await succeed('m1', 'update_task', { task_id: task.id, due_date: SATURDAY })
      expect(weekend.due_warning).toEqual({ due_date: SATURDAY, nearest_workday: MONDAY_AFTER })
      expect(weekend.task.due_date).toBe(SATURDAY)
      expect(weekend.changed).toEqual(['due_date'])
      const holiday = await tool('m1', 'update_task', { task_id: task.id, due_date: '2026-11-04' })
      expect(holiday.structuredContent!.due_warning).toEqual({ due_date: '2026-11-04', nearest_workday: '2026-11-05' })
      expect(text(holiday)).toContain('Срок выпадает на нерабочий день')
      // The date stays: no warning for a new time or a new title on it, nor for a working day.
      expect((await succeed('m1', 'update_task', { task_id: task.id, due_time: '10:00' })).due_warning).toBeNull()
      expect((await succeed('m1', 'update_task', { task_id: task.id, due_date: DAY })).due_warning).toBeNull()
    })

    it('turns a change of the responsible into a request with a reason, and warns about the requested day off', async () => {
      const task = await create('m1', { title: 'Перенос', responsible: 'e1', due_time: '12:00' })
      await succeed('e1', 'accept_task', { task_id: task.id })

      const noReason = refusal(await tool('e1', 'update_task', { task_id: task.id, due_date: NEXT_DAY }))
      expect(noReason).toMatchObject({ code: 'reason_required', category: 'rule', field: 'reason' })

      const asked = await tool('e1', 'update_task', { task_id: task.id, due_date: SATURDAY, reason: 'Жду поставку' })
      expect(asked.isError, text(asked)).toBeUndefined()
      expect(asked.structuredContent).toMatchObject({
        changed: [],
        due_change_requested: true,
        due_warning: { due_date: SATURDAY, nearest_workday: MONDAY_AFTER },
        task: { due_date: DAY, due_time: '12:00' },
      })
      expect(text(asked)).toContain('Срок сам не меняется')
      const [request] = await db().select().from(dueChangeRequests).where(eq(dueChangeRequests.taskId, task.id))
      expect(request).toMatchObject({ newDueDate: SATURDAY, state: 'pending', reason: 'Жду поставку' })

      // A second request waits for the first one, and nothing else in the same call is done before it is refused.
      const second = refusal(await tool('e1', 'update_task', { task_id: task.id, due_date: NEXT_DAY, reason: 'Ещё', coexecutors_add: ['e2'] }))
      expect(second).toMatchObject({ code: 'due_request_pending', category: 'conflict' })
      expect((await succeed('m1', 'get_task', { task_id: task.id })).task.coexecutors).toEqual([])
      expect(await db().select().from(dueChangeRequests).where(eq(dueChangeRequests.taskId, task.id))).toHaveLength(1)
    })

    it('asks to clear the time through a request too', async () => {
      const task = await create('m1', { title: 'Убрать время', responsible: 'e1', due_time: '12:00' })
      const asked = await succeed('e1', 'update_task', { task_id: task.id, due_time: null, reason: 'Время не важно' })
      expect(asked).toMatchObject({ due_change_requested: true, changed: [], due_warning: null })
      const [request] = await db().select().from(dueChangeRequests).where(eq(dueChangeRequests.taskId, task.id))
      expect(request).toMatchObject({ newDueDate: DAY, newDueTime: null })
      const approved = await succeed('m1', 'decide_due_request', { task_id: task.id, approve: true })
      expect(approved.task).toMatchObject({ due_date: DAY, due_time: null })
    })

    it('does not let the responsible of a hot task ask for a later date', async () => {
      const task = await create('m1', { title: 'Горит срок', responsible: 'e1', priority: 'hot' })
      const refused = refusal(await tool('e1', 'update_task', { task_id: task.id, due_date: NEXT_DAY, reason: 'Нужно больше времени' }))
      expect(refused).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(refused.message).toContain('горящей задачи')
    })

    it('lets the author approve or reject the request, and nobody else', async () => {
      const task = await create('m1', { title: 'Решить перенос', responsible: 'e1' })
      expect(refusal(await tool('m1', 'decide_due_request', { task_id: task.id, approve: true }))).toMatchObject({ code: 'not_found', category: 'not_found' })

      await succeed('e1', 'update_task', { task_id: task.id, due_date: NEXT_DAY, reason: 'Сдвиг' })
      const byResponsible = refusal(await tool('e1', 'decide_due_request', { task_id: task.id, approve: true }))
      expect(byResponsible).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect((await row(task.id)).dueDate).toBe(DAY)

      const approved = await tool('m1', 'decide_due_request', { task_id: task.id, approve: true, comment: 'Хорошо' })
      expect(approved.isError, text(approved)).toBeUndefined()
      expect(approved.structuredContent).toMatchObject({ approved: true, due_warning: null, task: { due_date: NEXT_DAY } })
      expect(text(approved)).toContain('Перенос срока одобрен')
      const [decided] = await eventsOf(task.id, 'due_change_decided')
      expect(decided!.payload).toMatchObject({ approved: true, comment: 'Хорошо', via: 'нейросеть' })
      const none = refusal(await tool('m1', 'decide_due_request', { task_id: task.id, approve: true }))
      expect(none).toMatchObject({ code: 'not_found', category: 'not_found' })
      expect(none.message).toContain('Нет запроса на перенос, ждущего решения')

      // Reject: the date stays; a request for a day off warns when it is approved.
      await succeed('e1', 'update_task', { task_id: task.id, due_date: SATURDAY, reason: 'На выходные' })
      const rejected = await succeed('m1', 'decide_due_request', { task_id: task.id, approve: false, comment: 'Нет' })
      expect(rejected).toMatchObject({ approved: false, due_warning: null, task: { due_date: NEXT_DAY } })
      expect((await row(task.id)).dueDate).toBe(NEXT_DAY)
      await succeed('e1', 'update_task', { task_id: task.id, due_date: SATURDAY, reason: 'Всё-таки' })
      const weekend = await tool('m1', 'decide_due_request', { task_id: task.id, approve: true })
      expect(weekend.structuredContent!.due_warning).toEqual({ due_date: SATURDAY, nearest_workday: MONDAY_AFTER })
      expect(text(weekend)).toContain('Срок выпадает на нерабочий день')
    })
  })

  describe('update_task: coexecutors and the document', () => {
    it('adds and removes coexecutors by name without listing the others', async () => {
      const task = await create('m1', { title: 'Команда', responsible: 'e1', coexecutors: ['e2'] })

      const added = await tool('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e3'] })
      expect(added.isError, text(added)).toBeUndefined()
      expect(added.structuredContent).toMatchObject({ changed: ['coexecutors'], task: { coexecutors: ['E2 Тестов', 'E3 Тестов'] } })
      const removed = await succeed('m1', 'update_task', { task_id: task.id, coexecutors_remove: ['e2'] })
      expect(removed).toMatchObject({ changed: ['coexecutors'], task: { coexecutors: ['E3 Тестов'] } })
      const both = await succeed('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e2'], coexecutors_remove: ['e3'] })
      expect(both.task.coexecutors).toEqual(['E2 Тестов'])
      expect((await eventsOf(task.id, 'coexecutors_changed')).map((event) => event.payload)).toEqual([
        { added: [ids().e3], removed: [], via: 'нейросеть' },
        { added: [], removed: [ids().e2], via: 'нейросеть' },
        { added: [ids().e2], removed: [ids().e3], via: 'нейросеть' },
      ])

      // Already there, or never there: nothing to do, and it says so.
      const again = await tool('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e2'], coexecutors_remove: ['e1'] })
      expect(again.structuredContent).toMatchObject({ changed: [], due_change_requested: false })
      expect(text(again)).toContain('Изменять нечего')
      expect(text(again)).toContain('E2 Тестов уже соисполнитель')
      expect(text(again)).toContain('не был соисполнителем')
    })

    it('keeps the rules for who may be a coexecutor', async () => {
      const task = await create('m1', { title: 'Правила', responsible: 'e1' })
      // Above the author: not by this person.
      expect(refusal(await tool('m1', 'update_task', { task_id: task.id, coexecutors_add: ['D1'] }))).toMatchObject({
        code: 'not_allowed_person',
        field: 'coexecutors_add',
      })
      // The responsible is no coexecutor.
      expect(refusal(await tool('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e1'] }))).toMatchObject({
        category: 'rule',
        field: 'coexecutors_add',
      })
      expect(refusal(await tool('m1', 'update_task', { task_id: task.id, coexecutors_remove: ['Зорро'] }))).toMatchObject({
        code: 'unknown_person',
        field: 'coexecutors_remove',
      })
      expect((await succeed('m1', 'get_task', { task_id: task.id })).task.coexecutors).toEqual([])
    })

    it('lets the responsible manage coexecutors but changes nothing at all when something else is not allowed', async () => {
      const task = await create('m1', { title: 'Мои помощники', responsible: 'e1' })
      expect((await succeed('e1', 'update_task', { task_id: task.id, coexecutors_add: ['e2'] })).task.coexecutors).toEqual(['E2 Тестов'])

      // The title is not the responsible's: the whole call is refused before the coexecutors are touched.
      const mixed = refusal(await tool('e1', 'update_task', { task_id: task.id, title: 'Чужое имя', coexecutors_remove: ['e2'] }))
      expect(mixed.code).toBe('forbidden')
      expect(await row(task.id)).toMatchObject({ title: 'Мои помощники' })
      expect((await succeed('m1', 'get_task', { task_id: task.id })).task.coexecutors).toEqual(['E2 Тестов'])

      // A coexecutor does not manage them.
      expect(refusal(await tool('e2', 'update_task', { task_id: task.id, coexecutors_remove: ['e2'] })).code).toBe('forbidden')
    })

    it('puts a coexecutor aside when he becomes the responsible', async () => {
      const task = await create('m1', { title: 'Роли', responsible: 'e1', coexecutors: ['e2'] })
      const swapped = await tool('m1', 'update_task', { task_id: task.id, responsible: 'e2' })
      expect(swapped.isError, text(swapped)).toBeUndefined()
      expect(swapped.structuredContent!.task).toMatchObject({ responsible: 'E2 Тестов', coexecutors: [] })
      expect(text(swapped)).toContain('Он больше не соисполнитель')
      // Moving the responsible and adding the former one as coexecutor in one call.
      const again = await succeed('m1', 'update_task', { task_id: task.id, responsible: 'e1', coexecutors_add: ['e2'] })
      expect(again.changed).toEqual(['responsible', 'coexecutors'])
      expect(again.task).toMatchObject({ responsible: 'E1 Тестов', coexecutors: ['E2 Тестов'] })
    })

    it('sets and removes the required document; the assistant is told what to do when it is missing', async () => {
      const task = await create('m1', { title: 'Акт', responsible: 'e1' })
      const on = await succeed('m1', 'update_task', { task_id: task.id, requires_document: true })
      expect(on).toMatchObject({ changed: ['requires_document'], task: { requires_document: true } })
      expect((await eventsOf(task.id, 'task_updated'))[0]!.payload).toMatchObject({ changes: { requiresDocument: { from: false, to: true } } })
      await succeed('e1', 'accept_task', { task_id: task.id })

      const blocked = refusal(await tool('e1', 'change_status', { task_id: task.id, status: 'done' }))
      expect(blocked).toMatchObject({ code: 'document_required', category: 'rule', details: { url: `https://tasks.example.test/?task=${task.id}` } })
      expect(blocked.message).toContain(`https://tasks.example.test/?task=${task.id}`)
      expect(blocked.message).toContain(`https://tasks.example.test/?task=${task.id}&attach=1`)
      expect(blocked.message).toContain('«Прикрепить»')
      expect(blocked.details).toMatchObject({ attach_url: `https://tasks.example.test/?task=${task.id}&attach=1` })

      // It is not for the responsible to switch off; the author may.
      expect(refusal(await tool('e1', 'update_task', { task_id: task.id, requires_document: false })).code).toBe('forbidden')
      expect(text(await tool('m1', 'update_task', { task_id: task.id, requires_document: true }))).toContain('Изменять нечего')
      expect((await succeed('m1', 'update_task', { task_id: task.id, requires_document: false })).task.requires_document).toBe(false)
      expect((await succeed('e1', 'change_status', { task_id: task.id, status: 'done' })).task.status).toBe('review')
    })

    it('refuses to change a finished task and says how to open it', async () => {
      const task = await create('m1', { title: 'Закрытая', responsible: 'e1' })
      await succeed('e1', 'change_status', { task_id: task.id, status: 'done' })
      await acceptResult('m1', task.id)
      for (const args of [{ title: 'Новое имя' }, { coexecutors_add: ['e2'] }, { due_date: NEXT_DAY }]) {
        const result = refusal(await tool('m1', 'update_task', { task_id: task.id, ...args }))
        expect(result, JSON.stringify(args)).toMatchObject({ code: 'forbidden', category: 'forbidden' })
        expect(result.message).toContain('change_status')
      }
      expect((await row(task.id)).title).toBe('Закрытая')
    })
  })

  describe('update_task: expected_updated_at', () => {
    it('refuses a task changed since it was read, and writes nothing', async () => {
      const task = await create('m1', { title: 'Версия', responsible: 'e1' })
      const first = await tool('m1', 'update_task', { task_id: task.id, title: 'Версия 2', expected_updated_at: task.updated_at })
      expect(first.isError, text(first)).toBeUndefined()
      const fresh = first.structuredContent!.task.updated_at as string
      expect(fresh).not.toBe(task.updated_at)

      const stale = refusal(await tool('m1', 'update_task', { task_id: task.id, title: 'Версия 3', expected_updated_at: task.updated_at }))
      expect(stale).toMatchObject({ code: 'conflict', category: 'conflict', field: 'expected_updated_at', retryable: false })
      expect(stale.message).toBe('Задачу уже изменили, прочитайте её заново (get_task).')
      expect((await row(task.id)).title).toBe('Версия 2')
      // Even with nothing to change the old version is reported.
      expect(refusal(await tool('m1', 'update_task', { task_id: task.id, title: 'Версия 2', expected_updated_at: task.updated_at })).code).toBe('conflict')

      const current = await tool('m1', 'update_task', { task_id: task.id, title: 'Версия 3', expected_updated_at: fresh })
      expect(current.isError, text(current)).toBeUndefined()
      expect(current.structuredContent!.task.title).toBe('Версия 3')

      // The same instant in another spelling is the same version.
      const latest = current.structuredContent!.task.updated_at as string
      const moscow = new Date(Date.parse(latest) + 3 * 3600_000).toISOString().replace('Z', '+03:00')
      expect((await tool('m1', 'update_task', { task_id: task.id, title: 'Версия 4', expected_updated_at: moscow })).isError).toBeUndefined()
    })

    it('notices a change made in the web app after the assistant read the task', async () => {
      const task = await create('m1', { title: 'Из приложения', responsible: 'e1' })
      expect((await mcp.company.call('m1', 'PATCH', `/api/tasks/${task.id}`, { description: 'Дописали в приложении' })).statusCode).toBe(200)
      const result = refusal(await tool('m1', 'update_task', { task_id: task.id, title: 'Затираю', expected_updated_at: task.updated_at }))
      expect(result.code).toBe('conflict')
      expect(await row(task.id)).toMatchObject({ title: 'Из приложения', description: 'Дописали в приложении' })
      // Without the version the call goes through, as it always did.
      expect((await tool('m1', 'update_task', { task_id: task.id, title: 'Без версии' })).isError).toBeUndefined()
    })

    it('lets only one of two simultaneous writes with the same version through', async () => {
      const task = await create('m1', { title: 'Гонка', responsible: 'e1' })
      const results = await Promise.all(
        ['A', 'B', 'C'].map((letter) => tool('m1', 'update_task', { task_id: task.id, title: `Гонка ${letter}`, expected_updated_at: task.updated_at })),
      )
      const winners = results.filter((result) => !result.isError)
      expect(winners).toHaveLength(1)
      for (const loser of results.filter((result) => result.isError)) expect(loser.structuredContent).toMatchObject({ code: 'conflict' })
      expect((await row(task.id)).title).toBe(winners[0]!.structuredContent!.task.title)
    })

    it('moves updated_at when coexecutors change, and checks expected_updated_at for them too', async () => {
      const task = await create('m1', { title: 'Участники', responsible: 'e1' })
      const added = await succeed('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e2'], expected_updated_at: task.updated_at })
      expect(Date.parse(added.task.updated_at)).toBeGreaterThan(Date.parse(task.updated_at))
      expect((await row(task.id)).updatedAt.toISOString()).toBe(added.task.updated_at)

      // The version read before the change is stale now: nothing is written.
      const stale = refusal(await tool('m1', 'update_task', { task_id: task.id, coexecutors_remove: ['e2'], expected_updated_at: task.updated_at }))
      expect(stale).toMatchObject({ code: 'conflict', category: 'conflict', field: 'expected_updated_at' })
      expect((await row(task.id)).updatedAt.toISOString()).toBe(added.task.updated_at)
      expect((await succeed('m1', 'get_task', { task_id: task.id })).task.coexecutors).toEqual(['E2 Тестов'])

      // The current one goes through, and so does a change of the task and the coexecutors together (checked once, before both).
      const removed = await succeed('m1', 'update_task', { task_id: task.id, coexecutors_remove: ['e2'], expected_updated_at: added.task.updated_at })
      expect(Date.parse(removed.task.updated_at)).toBeGreaterThan(Date.parse(added.task.updated_at))
      const both = await succeed('m1', 'update_task', { task_id: task.id, title: 'Участники 2', coexecutors_add: ['e2'], expected_updated_at: removed.task.updated_at })
      expect(both.changed).toEqual(['title', 'coexecutors'])
      expect(both.task).toMatchObject({ title: 'Участники 2', coexecutors: ['E2 Тестов'] })

      // A change that changes nothing keeps the version.
      const same = await succeed('m1', 'update_task', { task_id: task.id, coexecutors_add: ['e2'] })
      expect(same.task.updated_at).toBe(both.task.updated_at)

      const listed = (await mcp.tools()).find((t) => t.name === 'update_task')!
      expect(listed.inputSchema.properties.expected_updated_at.description).toContain('Соисполнители updated_at тоже двигают')
      expect(listed.inputSchema.properties.expected_updated_at.description).not.toContain('не меняют')
    })

    it('answers a badly written version in Russian', async () => {
      const task = await create('m1', { title: 'Формат', responsible: 'e1' })
      const bad = refusal(await tool('m1', 'update_task', { task_id: task.id, title: 'x', expected_updated_at: 'вчера' }))
      expect(bad).toMatchObject({ code: 'validation', field: 'expected_updated_at' })
      expect(bad.message).toBe('Параметр expected_updated_at: Ожидается дата и время ISO, как updated_at из get_task.')
    })
  })

  describe('the service behind it', () => {
    const service = () => new TaskService(db())
    const actor = (who: Person): Actor => ({ id: ids()[who], role: who === 'o' ? 'owner' : 'member', isAdmin: who === 'o' || who === 'adm' })

    it('checks the version under the lock of the task, and only when asked to', async () => {
      const made = await service().create(actor('m1'), CreateTaskInput.parse({ title: 'Сервис', responsibleId: ids().e1, dueDate: DAY }))
      await expect(service().update(actor('m1'), made.id, { title: 'X' }, { expectedUpdatedAt: '2000-01-01T00:00:00.000Z' })).rejects.toMatchObject({
        status: 409,
        body: { error: 'conflict' },
      })
      // Text that is no date never matches, and does not crash.
      await expect(service().update(actor('m1'), made.id, { title: 'X' }, { expectedUpdatedAt: 'не дата' })).rejects.toMatchObject({ status: 409 })
      expect((await row(made.id)).title).toBe('Сервис')

      // The web app passes no options: nothing changes for it.
      const web = await service().update(actor('m1'), made.id, { title: 'Из веба' })
      expect(web.title).toBe('Из веба')
      const next = await service().update(actor('m1'), made.id, { title: 'С версией' }, { expectedUpdatedAt: web.updatedAt })
      expect(next).toMatchObject({ title: 'С версией' })
      expect(next.updatedAt).not.toBe(web.updatedAt)

      // The rights are checked as before: a stranger still gets «не найдено», the responsible «нельзя».
      await expect(service().update(actor('m2'), made.id, { title: 'Чужой' }, { expectedUpdatedAt: next.updatedAt })).rejects.toMatchObject({ status: 404 })
      await expect(service().update(actor('e1'), made.id, { title: 'Не мой' }, { expectedUpdatedAt: next.updatedAt })).rejects.toMatchObject({ status: 403 })
    })
  })

  describe('accepting, completing, returning, declining, cancelling', () => {
    it('keeps the comment of an action in the history of the task', async () => {
      const task = await create('m1', { title: 'С комментариями', responsible: 'e1' })
      await succeed('e1', 'accept_task', { task_id: task.id, comment: 'Начал, жду поставку' })
      expect((await eventsOf(task.id, 'task_started'))[0]!.payload).toMatchObject({ from: 'new', to: 'in_progress', comment: 'Начал, жду поставку', via: 'нейросеть' })

      await succeed('e1', 'change_status', { task_id: task.id, status: 'done', comment: 'Готово, акт подписан' })
      expect((await eventsOf(task.id, 'task_submitted'))[0]!.payload).toMatchObject({ to: 'review', comment: 'Готово, акт подписан' })
      await acceptResult('m1', task.id)

      const reopened = await tool('m1', 'change_status', { task_id: task.id, status: 'in_progress', comment: 'Нет фотографий' })
      expect(reopened.isError, text(reopened)).toBeUndefined()
      expect(reopened.structuredContent!.task.status).toBe('in_progress')
      expect(text(reopened)).toContain('возвращена в работу')
      expect((await eventsOf(task.id, 'task_reopened'))[0]!.payload).toMatchObject({ from: 'done', to: 'in_progress', comment: 'Нет фотографий' })

      await succeed('m1', 'cancel_task', { task_id: task.id, comment: 'Уже не нужно' })
      expect((await eventsOf(task.id, 'task_cancelled'))[0]!.payload).toMatchObject({ comment: 'Уже не нужно', via: 'нейросеть' })

      // The history of the task is the one the web app shows.
      const history = (await mcp.company.call('m1', 'GET', `/api/tasks/${task.id}`)).json().events as { type: string; payload: { comment?: string } }[]
      expect(history.find((event) => event.type === 'task_started')!.payload.comment).toBe('Начал, жду поставку')
    })

    describe('a task with subtasks', () => {
      /** Parent: author m1, responsible e1; subtasks by e1 for e2 and for e1. */
      async function family(extra: Record<string, unknown> = {}) {
        const parent = await create('m1', { title: 'Основная', responsible: 'e1' })
        const first = await create('e1', { title: 'Первая', responsible: 'e2', parent_id: parent.id, ...extra })
        const second = await create('e1', { title: 'Вторая', responsible: 'e1', parent_id: parent.id })
        return { parent, first, second }
      }
      const blockedOf = async (who: Person, taskId: string) =>
        (await succeed(who, 'get_task', { task_id: taskId })).blocked_reasons as { action: string; code: string; message: string }[]

      it('does not let the responsible complete it and names the open subtasks and the author to ask', async () => {
        const { parent, first, second } = await family()
        const refused = refusal(await tool('e1', 'change_status', { task_id: parent.id, status: 'done', with_subtasks: true }))
        expect(refused).toMatchObject({ code: 'subtasks_open', category: 'rule', field: 'with_subtasks' })
        expect(refused.message).toContain(`• ${first.id} «Первая» — E2 Тестов`)
        expect(refused.message).toContain(`• ${second.id} «Вторая» — E1 Тестов`)
        expect(refused.message).toContain('завершите с проверкой либо отмените каждую подзадачу')
        expect(refused.details.subtasks).toEqual([
          { id: first.id, title: 'Первая', responsible: 'E2 Тестов' },
          { id: second.id, title: 'Вторая', responsible: 'E1 Тестов' },
        ])
        expect((await row(parent.id)).status).not.toBe('done')
        expect((await row(first.id)).status).not.toBe('done')

        // The card says the same before anyone tries.
        const reason = (await blockedOf('e1', parent.id)).find((r) => r.action === 'complete')
        expect(reason).toMatchObject({ code: 'subtasks_open' })
        expect(reason!.message).toContain('with_subtasks=true не обходит')
        expect(reason!.message).toContain(first.id)
      })

      it('refuses author/owner substitution and never closes unfinished children through with_subtasks', async () => {
        const { parent, first, second } = await family()
        await succeed('m1', 'checklist_add', { task_id: parent.id, text: 'Пункт' })
        for (const who of ['m1', 'o'] as const) {
          const refused = refusal(await tool(who, 'change_status', { task_id: parent.id, status: 'done' }))
          expect(refused).toMatchObject({ code: 'forbidden', category: 'forbidden' })
          expect(refused.message).toContain('только ответственный')
          expect((await row(parent.id)).status).not.toBe('done')
        }
        const reason = (await blockedOf('m1', parent.id)).find((r) => r.action === 'complete')
        expect(reason).toBeUndefined()

        const done = await tool('m1', 'change_status', { task_id: parent.id, status: 'done', with_subtasks: true })
        expect(refusal(done)).toMatchObject({ code: 'forbidden' })
        for (const sub of [first, second]) expect(await row(sub.id)).toMatchObject({ status: 'new', cancelled: false })
        expect(await eventsOf(first.id, 'task_completed')).toHaveLength(0)
        expect(text(done).toLowerCase()).not.toMatch(/балл|рейтинг/)
      })

      it('gives the links for the files when a subtask needs a document', async () => {
        const { parent, first } = await family({ requires_document: true })
        expect(refusal(await tool('e1', 'change_status', { task_id: parent.id, status: 'done', with_subtasks: true })).code).toBe('subtasks_open')
        const refused = refusal(await tool('e2', 'change_status', { task_id: first.id, status: 'done' }))
        expect(refused).toMatchObject({ code: 'document_required', category: 'rule' })
        expect(refused.message).toContain('attach=1')
        expect(refused.details).toMatchObject({ attach_url: expect.stringContaining('attach=1') })
        expect((await row(parent.id)).status).not.toBe('done')
      })

      it('cancels the open subtasks with the task and says so', async () => {
        const { parent, first, second } = await family()
        const cancelled = await tool('m1', 'cancel_task', { task_id: parent.id, comment: 'Не нужна' })
        expect(cancelled.isError, text(cancelled)).toBeUndefined()
        expect(text(cancelled)).toContain('Открытые подзадачи (2) отменены вместе с ней')
        for (const sub of [first, second]) expect(await row(sub.id)).toMatchObject({ status: 'done', cancelled: true })
      })

      it('describes it in the schema and the descriptions', async () => {
        const tools = await mcp.tools()
        const status = tools.find((t) => t.name === 'change_status')!
        expect(Object.keys(status.inputSchema.properties)).toContain('with_subtasks')
        expect(status.description).toMatch(/подзадач/)
        expect(status.description).toMatch(/with_subtasks=true/)
        expect(tools.find((t) => t.name === 'cancel_task')!.description).toMatch(/подзадачи отменяются/)
        expect(status.description.toLowerCase()).not.toMatch(/балл|рейтинг/)
      })
    })

    it('explains the three kinds of «in_progress»: accepting, reopening, and already in work', async () => {
      const task = await create('m1', { title: 'Статусы', responsible: 'e1' })
      // Only the responsible accepts.
      const byAuthor = refusal(await tool('m1', 'change_status', { task_id: task.id, status: 'in_progress' }))
      expect(byAuthor).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byAuthor.message).toContain('E1 Тестов')
      expect((await row(task.id)).status).toBe('new')

      expect((await succeed('e1', 'change_status', { task_id: task.id, status: 'in_progress' })).task.status).toBe('in_progress')
      const again = refusal(await tool('e1', 'change_status', { task_id: task.id, status: 'in_progress' }))
      expect(again).toMatchObject({ code: 'invalid_transition', category: 'rule' })
      expect(again.message).toContain('уже в работе')

      // Complete: a coexecutor may not.
      const shared = await create('m1', { title: 'Общая', responsible: 'e1', coexecutors: ['e2'] })
      const byCoexecutor = refusal(await tool('e2', 'change_status', { task_id: shared.id, status: 'done' }))
      expect(byCoexecutor.code).toBe('forbidden')
      expect(byCoexecutor.message).toContain('ответственный')

      await succeed('e1', 'change_status', { task_id: task.id, status: 'done' })
      expect((await row(task.id)).status).toBe('review')
      expect(refusal(await tool('e1', 'change_status', { task_id: task.id, status: 'done' })).message).toContain('уже на проверке')
      await acceptResult('m1', task.id)
      // Reopening: not the responsible's, and a reason is needed.
      const byResponsible = refusal(await tool('e1', 'change_status', { task_id: task.id, status: 'in_progress', comment: 'Ещё' }))
      expect(byResponsible.code).toBe('forbidden')
      expect(byResponsible.message).toContain('постановщик')
      const noReason = refusal(await tool('m1', 'change_status', { task_id: task.id, status: 'in_progress' }))
      expect(noReason).toMatchObject({ code: 'comment_required', category: 'rule', field: 'comment' })
      expect(noReason.message).toContain('нужна причина')
      expect((await row(task.id)).status).toBe('done')
    })

    it('does not reopen a finished task through accept_task', async () => {
      const own = await create('m1', { title: 'Своя', responsible: 'я' })
      await succeed('m1', 'accept_task', { task_id: own.id })
      await succeed('m1', 'change_status', { task_id: own.id, status: 'done' })
      const result = refusal(await tool('m1', 'accept_task', { task_id: own.id, comment: 'Снова' }))
      expect(result).toMatchObject({ code: 'invalid_transition', category: 'rule' })
      expect(result.message).toContain('change_status')
      expect((await row(own.id)).status).toBe('done')
    })

    it('puts a reopened hot task behind another hot task and says what to do', async () => {
      const hot = await create('m1', { title: 'Была горящей', responsible: 'e1', priority: 'hot' })
      await succeed('e1', 'change_status', { task_id: hot.id, status: 'done' })
      await acceptResult('m1', hot.id)
      await create('m1', { title: 'Стала горящей', responsible: 'e1', priority: 'hot' })
      const refused = refusal(await tool('m1', 'change_status', { task_id: hot.id, status: 'in_progress', comment: 'Вернуть' }))
      expect(refused).toMatchObject({ code: 'hot_limit', category: 'conflict' })
      expect(refused.message).toContain('Стала горящей')
      expect(refused.message).toContain('update_task')
      expect((await row(hot.id)).status).toBe('done')
    })

    it('cancels only for the author or the owner, and only with a reason', async () => {
      const task = await create('m1', { title: 'Отмена', responsible: 'e1' })
      const missing = refusal(await tool('m1', 'cancel_task', { task_id: task.id }))
      expect(missing).toMatchObject({ code: 'validation', field: 'comment' })
      expect(missing.message).toBe('Не указан параметр comment.')
      expect(refusal(await tool('m1', 'cancel_task', { task_id: task.id, comment: '   ' })).message).toBe('Параметр comment не может быть пустым.')

      const byResponsible = refusal(await tool('e1', 'cancel_task', { task_id: task.id, comment: 'Не хочу' }))
      expect(byResponsible).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byResponsible.message).toContain('decline_task')
      expect(refusal(await tool('e2', 'cancel_task', { task_id: task.id, comment: 'Чужая' })).category).toBe('not_found')
      expect((await row(task.id)).status).toBe('new')

      const cancelled = await tool('m1', 'cancel_task', { task_id: task.id, comment: 'Не нужна' })
      expect(cancelled.isError, text(cancelled)).toBeUndefined()
      expect(cancelled.structuredContent!.task).toMatchObject({ status: 'done', cancelled: true })
      expect(await row(task.id)).toMatchObject({ status: 'done', cancelled: true })
      const again = refusal(await tool('m1', 'cancel_task', { task_id: task.id, comment: 'Ещё раз' }))
      expect(again).toMatchObject({ code: 'invalid_transition', category: 'rule' })
      expect(again.message).toContain('отменена')

      // The owner cancels a task of anybody; the cancelled one can be brought back with a reason.
      const other = await create('m1', { title: 'Собственник отменяет', responsible: 'e2' })
      expect((await succeed('o', 'cancel_task', { task_id: other.id, comment: 'Решение собственника' })).task.cancelled).toBe(true)
      const back = await succeed('m1', 'change_status', { task_id: other.id, status: 'in_progress', comment: 'Передумали' })
      expect(back.task).toMatchObject({ status: 'in_progress', cancelled: false })
    })

    it('declines only a task of someone else that waits for acceptance, with a reason', async () => {
      // One's own task cannot be declined: the text says why and what to do instead.
      const own = await create('e1', { title: 'Себе', responsible: 'я' })
      const ownRefusal = refusal(await tool('e1', 'decline_task', { task_id: own.id, comment: 'Не хочу' }))
      expect(ownRefusal).toMatchObject({ code: 'forbidden', category: 'forbidden', retryable: false })
      expect(ownRefusal.message).toContain('сами себе')
      expect(ownRefusal.message).toContain('cancel_task')
      expect(ownRefusal.field).toBeUndefined()
      expect(await row(own.id)).toMatchObject({ declinedAt: null })

      const task = await create('m1', { title: 'Не по силам', responsible: 'e2' })
      expect(refusal(await tool('e2', 'decline_task', { task_id: task.id })).message).toBe('Не указан параметр comment.')
      expect(refusal(await tool('m1', 'decline_task', { task_id: task.id, comment: 'Это моя' })).message).toContain('только ответственный')
      const declined = await tool('e2', 'decline_task', { task_id: task.id, comment: 'Нет допуска' })
      expect(declined.isError, text(declined)).toBeUndefined()
      expect(declined.structuredContent!.task).toMatchObject({ declined: true, decline_comment: 'Нет допуска', status: 'new' })
      expect((await eventsOf(task.id, 'task_declined'))[0]!.payload).toMatchObject({ comment: 'Нет допуска', via: 'нейросеть' })
      const twice = refusal(await tool('e2', 'decline_task', { task_id: task.id, comment: 'Ещё раз' }))
      expect(twice).toMatchObject({ code: 'invalid_transition', category: 'rule' })
      expect(twice.message).toContain('уже отказались')
      // A declined task cannot be taken any more.
      expect(refusal(await tool('e2', 'accept_task', { task_id: task.id })).code).toBe('forbidden')

      const started = await create('m1', { title: 'Уже в работе', responsible: 'e2' })
      await succeed('e2', 'accept_task', { task_id: started.id })
      const late = refusal(await tool('e2', 'decline_task', { task_id: started.id, comment: 'Поздно' }))
      expect(late).toMatchObject({ code: 'invalid_transition', category: 'rule' })
      expect(late.message).toContain('в работе')
    })
  })

  describe('remind_task', () => {
    it('tells when it may be repeated, and refuses to repeat within the cooldown with the time', async () => {
      const task = await create('m1', { title: 'Напомнить', responsible: 'e1' })
      const first = await tool('m1', 'remind_task', { task_id: task.id })
      expect(first.isError, text(first)).toBeUndefined()
      const next = Date.parse(first.structuredContent!.next_allowed_at)
      expect(Math.abs(next - (Date.now() + PING_COOLDOWN_MINUTES * 60_000))).toBeLessThan(60_000)
      const clock = moscowParts(new Date(next)).time.slice(0, 5)
      expect(text(first)).toContain(`Снова напомнить можно в ${clock}`)
      expect(first.structuredContent!.task.id).toBe(task.id)
      expect(await db().select().from(notifications).where(and(eq(notifications.taskId, task.id), eq(notifications.event, 'ping'), eq(notifications.userId, ids().e1)))).toHaveLength(1)
      expect(await eventsOf(task.id, 'task_pinged')).toHaveLength(1)

      const again = refusal(await tool('m1', 'remind_task', { task_id: task.id }))
      expect(again).toMatchObject({ code: 'conflict', category: 'rate_limit', retryable: true })
      expect(again.retry_after_ms).toBeGreaterThan((PING_COOLDOWN_MINUTES - 1) * 60_000)
      expect(again.retry_after_ms).toBeLessThanOrEqual(PING_COOLDOWN_MINUTES * 60_000)
      expect(Math.abs(Date.parse(again.details.next_allowed_at) - next)).toBeLessThan(60_000)
      expect(again.message).toMatch(/^Уже напоминали, снова можно в \d{2}:\d{2}\.$/)
      expect(again.message).toContain(moscowParts(new Date(again.details.next_allowed_at)).time.slice(0, 5))
      expect(await eventsOf(task.id, 'task_pinged')).toHaveLength(1)

      // The owner and an administrator may remind too (a fresh task: the cooldown is per task).
      const other = await create('m1', { title: 'Напомнить ещё', responsible: 'e1' })
      expect((await tool('o', 'remind_task', { task_id: other.id })).isError).toBeUndefined()
      const third = await create('m1', { title: 'Напомнить админом', responsible: 'e1' })
      expect((await tool('adm', 'remind_task', { task_id: third.id })).isError).toBeUndefined()
    })

    it('says who may not remind and when nobody can be reminded', async () => {
      const task = await create('m1', { title: 'Кто напомнит', responsible: 'e1', coexecutors: ['e2'] })
      const byResponsible = refusal(await tool('e1', 'remind_task', { task_id: task.id }))
      expect(byResponsible).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      expect(byResponsible.message).toContain('себе напомнить нельзя')
      expect(refusal(await tool('e2', 'remind_task', { task_id: task.id })).message).toContain('постановщик, собственник и сотрудник с правом менять чужие задачи')
      expect(refusal(await tool('e3', 'remind_task', { task_id: task.id })).category).toBe('not_found')
      expect(await eventsOf(task.id, 'task_pinged')).toHaveLength(0)

      await succeed('e1', 'change_status', { task_id: task.id, status: 'done' })
      await acceptResult('m1', task.id)
      expect(refusal(await tool('m1', 'remind_task', { task_id: task.id })).message).toContain('напоминать нечего')

      const declined = await create('m1', { title: 'Отказались', responsible: 'e2' })
      await succeed('e2', 'decline_task', { task_id: declined.id, comment: 'Нет времени' })
      const result = refusal(await tool('m1', 'remind_task', { task_id: declined.id }))
      expect(result.category).toBe('rule')
      expect(result.message).toContain('отказался')
    })
  })

  describe('rights and visibility on every new tool', () => {
    it('shows a task outside the visibility as not found, writes nothing', async () => {
      const secret = await create('m2', { title: 'Секрет второго отдела', responsible: 'e3' })
      const attempts: [string, Record<string, unknown>][] = [
        ['update_task', { title: 'Взлом' }],
        ['change_status', { status: 'done' }],
        ['accept_task', {}],
        ['decline_task', { comment: 'Нет' }],
        ['cancel_task', { comment: 'Нет' }],
        ['remind_task', {}],
        ['decide_due_request', { approve: true }],
        ['request_hot', {}],
        ['cancel_hot_request', {}],
        ['decide_hot_request', { approve: true }],
        ['create_task', { title: 'Подзадача', responsible: 'e2', due_date: DAY, parent_id: secret.id }],
      ]
      for (const [name, args] of attempts) {
        const result = await tool('e1', name, { ...(name === 'create_task' ? {} : { task_id: secret.id }), ...args })
        expect(result.isError, name).toBe(true)
        expect(result.structuredContent!.category, name).toBe('not_found')
      }
      expect(await row(secret.id)).toMatchObject({ title: 'Секрет второго отдела', status: 'new', priority: 'medium' })
    })

    it('answers wrong arguments of the new tools in Russian', async () => {
      const task = await create('m1', { title: 'Аргументы', responsible: 'e1' })
      const cases: [string, Record<string, unknown>, Person, string][] = [
        ['decide_due_request', { task_id: task.id, approve: 'да' }, 'm1', 'Параметр approve: неверный тип, нужно true или false.'],
        ['decide_due_request', { task_id: task.id }, 'm1', 'Не указан параметр approve.'],
        ['update_task', { task_id: task.id, due_time: '25:00' }, 'm1', 'Параметр due_time: Ожидается время HH:mm.'],
        ['update_task', { task_id: task.id, coexecutors_add: 'e2' }, 'm1', 'Параметр coexecutors_add: неверный тип, нужно список.'],
        ['update_task', { task_id: task.id, priority: 'urgent' }, 'm1', 'Параметр priority: допустимые значения — low, medium, high, hot.'],
        ['decline_task', { task_id: task.id, comment: 'x'.repeat(2001) }, 'e1', 'Параметр comment: не длиннее 2000 символов (сейчас 2001).'],
        ['request_hot', { task_id: task.id, comment: 'x'.repeat(1001) }, 'm1', 'Параметр comment: не длиннее 1000 символов (сейчас 1001).'],
      ]
      for (const [name, args, who, message] of cases) {
        const result = await tool(who, name, args)
        expect(result.isError, name).toBe(true)
        expect(text(result), name).toBe(message)
        expect(result.structuredContent, name).toMatchObject({ code: 'validation', category: 'validation', retryable: false })
      }
    })
  })
})
