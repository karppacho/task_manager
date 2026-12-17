import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { checklistItems, messages, notifications, taskEvents } from '../db/schema'
import type { Person } from '../test/company'
import { TEST_DATABASE_URL } from '../test/test-db'
import { text, TOMORROW, useMcp } from './test-helpers'

describe.skipIf(!TEST_DATABASE_URL)('MCP: checklist and comments of a task', { timeout: 30_000 }, () => {
  const mcp = useMcp()
  const { tool } = mcp
  const db = () => mcp.testDb.db

  const create = async (who: Person, args: Record<string, unknown>) => {
    const result = await tool(who, 'create_task', { due_date: TOMORROW, ...args })
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!.task as { id: string }
  }
  const events = (taskId: string, type: string) =>
    db().select().from(taskEvents).where(and(eq(taskEvents.taskId, taskId), eq(taskEvents.type, type)))
  const itemsOf = (taskId: string) => db().select().from(checklistItems).where(eq(checklistItems.taskId, taskId))
  const message = async (id: string) => (await db().select().from(messages).where(eq(messages.id, id)))[0]!
  const comment = async (who: Person, taskId: string, body: string) => {
    const result = await tool(who, 'add_comment', { task_id: taskId, text: body })
    expect(result.isError, text(result)).toBeUndefined()
    return result.structuredContent!.comment.id as string
  }
  const acceptResult = async (taskId: string) => {
    const details = (await mcp.company.call('m1', 'GET', `/api/tasks/${taskId}`)).json()
    expect(details.task.status).toBe('review')
    expect((await mcp.company.call('m1', 'POST', `/api/tasks/${taskId}/review`, { action: 'accept', submissionEventId: details.currentSubmission.eventId })).statusCode).toBe(200)
  }

  describe('published contract', () => {
    it('marks the removals as destructive and gives every new tool a strict output schema', async () => {
      const tools = await mcp.tools()
      const byName = (name: string) => tools.find((t) => t.name === name)!
      for (const name of ['checklist_remove', 'delete_comment']) {
        expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: false })
      }
      for (const name of ['checklist_update', 'edit_comment']) {
        expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true })
      }
      for (const name of ['checklist_add', 'add_comment']) {
        expect(byName(name).annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false })
      }

      const keys: Record<string, string[]> = {
        checklist_add: ['item', 'task_id', 'checklist'],
        checklist_update: ['item', 'task_id', 'checklist'],
        checklist_remove: ['removed_item_id', 'task_id', 'checklist'],
        edit_comment: ['comment'],
        delete_comment: ['deleted', 'comment_id', 'task_id'],
      }
      for (const [name, own] of Object.entries(keys)) {
        const output = byName(name).outputSchema as { additionalProperties: boolean; required?: string[]; properties: Record<string, unknown> }
        expect(output.additionalProperties, name).toBe(false)
        expect(output.required ?? [], name).toEqual([])
        expect(Object.keys(output.properties), name).toEqual(expect.arrayContaining([...own, 'error', 'code', 'category']))
        expect(byName(name).description, name).toMatch(/у пользователя не спрашивай/)
      }
      // Only the one that creates takes a retry key.
      expect(Object.keys(byName('checklist_add').inputSchema.properties)).toContain('request_id')
      for (const name of ['checklist_update', 'checklist_remove', 'edit_comment', 'delete_comment']) {
        expect(Object.keys(byName(name).inputSchema.properties), name).not.toContain('request_id')
      }
      expect(byName('checklist_add').inputSchema.properties.text.maxLength).toBe(500)
      expect(byName('edit_comment').inputSchema.properties.text.maxLength).toBe(4000)
    })

    it('answers bad arguments in Russian', async () => {
      const cases: [string, Record<string, unknown>, Person, string][] = [
        ['checklist_add', { task_id: randomUUID(), text: '   ' }, 'e1', 'Параметр text не может быть пустым.'],
        ['checklist_add', { task_id: randomUUID(), text: 'x'.repeat(501) }, 'e1', 'Параметр text: не длиннее 500 символов (сейчас 501).'],
        ['checklist_add', { text: 'Без задачи' }, 'e1', 'Не указан параметр task_id.'],
        ['checklist_update', { item_id: randomUUID(), done: 'да' }, 'e1', 'Параметр done: неверный тип, нужно true или false.'],
        ['edit_comment', { comment_id: randomUUID(), text: 'y'.repeat(4001) }, 'e1', 'Параметр text: не длиннее 4000 символов (сейчас 4001).'],
        ['edit_comment', { comment_id: randomUUID(), text: '  ' }, 'e1', 'Параметр text не может быть пустым.'],
        ['delete_comment', {}, 'e1', 'Не указан параметр comment_id.'],
      ]
      for (const [name, args, who, message] of cases) {
        const result = await tool(who, name, args)
        expect(result.isError, name).toBe(true)
        expect(text(result), name).toBe(message)
        expect(result.structuredContent, name).toMatchObject({ code: 'validation', category: 'validation', retryable: false })
      }
      // Nothing to change is a mistake of the call, not a silent success.
      const empty = await tool('e1', 'checklist_update', { item_id: randomUUID() })
      expect(empty.structuredContent).toMatchObject({ code: 'validation', category: 'validation', details: { fields: ['text', 'done'] } })
      expect(text(empty)).toBe('Укажите, что изменить в пункте: новый текст (text) или отметку (done).')
    })
  })

  describe('create_task with a checklist', () => {
    it('creates the items together with a task and with a subtask', async () => {
      const result = await tool('m1', 'create_task', { title: 'С пунктами', responsible: 'e1', due_date: TOMORROW, checklist: ['Первый', 'Второй'] })
      expect(result.isError, text(result)).toBeUndefined()
      const task = result.structuredContent!.task as { id: string }
      expect((await itemsOf(task.id)).sort((a, b) => a.sort - b.sort).map((i) => i.text)).toEqual(['Первый', 'Второй'])
      expect(await events(task.id, 'checklist_item_added')).toHaveLength(0)

      const sub = await create('m1', { title: 'Под', responsible: 'e1', parent_id: task.id, checklist: ['Раз'] })
      expect((await itemsOf(sub.id)).map((i) => i.text)).toEqual(['Раз'])

      const bare = await create('m1', { title: 'Без пунктов', responsible: 'e1' })
      expect(await itemsOf(bare.id)).toHaveLength(0)
      const tools = await mcp.tools()
      expect(Object.keys(tools.find((t) => t.name === 'create_task')!.inputSchema.properties)).toContain('checklist')
    })
  })

  describe('checklist', () => {
    it('adds, ticks, renames and removes items; the history says it was an assistant', async () => {
      const task = await create('m1', { title: 'Подготовить презентацию', responsible: 'e1' })

      const first = await tool('e1', 'checklist_add', { task_id: task.id, text: '  Проверить тексты  ' })
      expect(first.isError, text(first)).toBeUndefined()
      expect(first.structuredContent).toEqual({
        item: { id: expect.any(String), text: 'Проверить тексты', done: false },
        task_id: task.id,
        checklist: { done: 0, total: 1 },
      })
      expect(text(first)).toBe(`Пункт добавлен в чек-лист (id ${first.structuredContent!.item.id}): «Проверить тексты». Выполнено 0 из 1.`)
      const second = await tool('e1', 'checklist_add', { task_id: task.id, text: 'Добавить иллюстрации' })
      expect(second.structuredContent!.checklist).toEqual({ done: 0, total: 2 })
      const firstId = first.structuredContent!.item.id as string
      const secondId = second.structuredContent!.item.id as string

      const ticked = await tool('e1', 'checklist_update', { item_id: firstId, done: true })
      expect(ticked.structuredContent).toEqual({
        item: { id: firstId, text: 'Проверить тексты', done: true },
        task_id: task.id,
        checklist: { done: 1, total: 2 },
      })
      expect(text(ticked)).toBe('Пункт «Проверить тексты»: отмечен выполненным. Выполнено 1 из 2.')

      const renamed = await tool('e1', 'checklist_update', { item_id: firstId, text: 'Проверить тексты и графики' })
      expect(renamed.structuredContent!.item).toEqual({ id: firstId, text: 'Проверить тексты и графики', done: true })
      expect(text(renamed)).toBe('Пункт «Проверить тексты и графики»: переименован. Выполнено 1 из 2.')

      // The same values again change nothing, and the answer does not claim they did.
      const before = (await events(task.id, 'checklist_item_updated')).length
      const same = await tool('e1', 'checklist_update', { item_id: firstId, done: true, text: 'Проверить тексты и графики' })
      expect(text(same)).toBe('Пункт «Проверить тексты и графики»: уже в таком виде, ничего не менялось. Выполнено 1 из 2.')
      expect(await events(task.id, 'checklist_item_updated')).toHaveLength(before)

      const both = await tool('e1', 'checklist_update', { item_id: firstId, done: false, text: 'Проверить тексты' })
      expect(text(both)).toBe('Пункт «Проверить тексты»: переименован, отметка снята. Выполнено 0 из 2.')

      // The app shows the same list, and the task card counts it.
      const web = (await mcp.company.call('m1', 'GET', `/api/tasks/${task.id}`)).json()
      expect(web.checklist.map((item: { text: string; done: boolean }) => [item.text, item.done])).toEqual([
        ['Проверить тексты', false],
        ['Добавить иллюстрации', false],
      ])
      expect((await tool('e1', 'get_task', { task_id: task.id })).structuredContent!.task.checklist).toEqual({ done: 0, total: 2 })

      const removed = await tool('e1', 'checklist_remove', { item_id: secondId })
      expect(removed.structuredContent).toEqual({ removed_item_id: secondId, task_id: task.id, checklist: { done: 0, total: 1 } })
      expect(text(removed)).toBe('Пункт «Добавить иллюстрации» удалён из чек-листа. Выполнено 0 из 1.')
      expect(await itemsOf(task.id)).toHaveLength(1)
      const last = await tool('e1', 'checklist_remove', { item_id: firstId })
      expect(last.structuredContent!.checklist).toEqual({ done: 0, total: 0 })
      expect(text(last)).toBe('Пункт «Проверить тексты» удалён из чек-листа. Чек-лист теперь пуст.')
      expect(await itemsOf(task.id)).toHaveLength(0)
      // Gone for good: a second removal finds nothing.
      expect((await tool('e1', 'checklist_remove', { item_id: firstId })).structuredContent).toMatchObject({ code: 'not_found', category: 'not_found', field: 'item_id' })

      for (const type of ['checklist_item_added', 'checklist_item_updated', 'checklist_item_removed']) {
        const written = await events(task.id, type)
        expect(written.length, type).toBeGreaterThan(0)
        for (const event of written) expect(event.payload, type).toMatchObject({ via: 'нейросеть' })
      }
      // What the person does in the app carries no mark.
      expect((await mcp.company.call('m1', 'POST', `/api/tasks/${task.id}/checklist`, { text: 'Из приложения' })).statusCode).toBe(201)
      expect((await events(task.id, 'checklist_item_added')).filter((event) => !('via' in event.payload))).toHaveLength(1)
    })

    it('repeats checklist_add with the same request_id without a second item', async () => {
      const task = await create('m1', { title: 'Повтор пункта', responsible: 'e1' })
      const args = { task_id: task.id, text: 'Один пункт', request_id: 'checklist-key-0001' }
      const first = await tool('e1', 'checklist_add', args)
      expect(first.structuredContent!.repeated).toBeUndefined()
      const again = await tool('e1', 'checklist_add', args)
      expect(again.isError).toBeUndefined()
      expect(again.structuredContent).toMatchObject({ repeated: true, item: { id: first.structuredContent!.item.id }, checklist: { done: 0, total: 1 } })
      expect(text(again)).toMatch(/^Повтор запроса/)
      expect(await itemsOf(task.id)).toHaveLength(1)
      expect(await events(task.id, 'checklist_item_added')).toHaveLength(1)

      // The key belongs to one action: another tool cannot take it, a new key adds the next item.
      const reused = await tool('e1', 'add_comment', { task_id: task.id, text: 'Другое действие', request_id: 'checklist-key-0001' })
      expect(reused.structuredContent).toMatchObject({ code: 'request_id_reused', category: 'validation', field: 'request_id' })
      const next = await tool('e1', 'checklist_add', { ...args, text: 'Второй пункт', request_id: 'checklist-key-0002' })
      expect(next.structuredContent).toMatchObject({ item: { text: 'Второй пункт' }, checklist: { done: 0, total: 2 } })
    })

    it('leaves the checklist to the author, the owner and the responsible, as the app does', async () => {
      const task = await create('m1', { title: 'Права на чек-лист', responsible: 'e1', coexecutors: ['e2'] })
      for (const who of ['m1', 'o', 'e1'] as const) {
        const added = await tool(who, 'checklist_add', { task_id: task.id, text: `Пункт от ${who}` })
        expect(added.isError, `${who}: ${text(added)}`).toBeUndefined()
        const ticked = await tool(who, 'checklist_update', { item_id: added.structuredContent!.item.id, done: true })
        expect(ticked.isError, `${who}: ${text(ticked)}`).toBeUndefined()
      }
      const [anItem] = await itemsOf(task.id)
      const snapshot = await itemsOf(task.id)

      // A coexecutor sees the task but does not run it. (An administrator holds right 11 and does, as the owner: wave C.)
      for (const who of ['e2'] as const) {
        for (const [name, args] of [
          ['checklist_add', { task_id: task.id, text: 'Лишний' }],
          ['checklist_update', { item_id: anItem!.id, done: false }],
          ['checklist_update', { item_id: anItem!.id, text: 'Переписали' }],
          ['checklist_remove', { item_id: anItem!.id }],
        ] as const) {
          const result = await tool(who, name, args)
          expect(result.isError, `${who} ${name}`).toBe(true)
          expect(result.structuredContent, `${who} ${name}`).toMatchObject({ code: 'forbidden', category: 'forbidden', retryable: false })
        }
      }
      expect(await itemsOf(task.id)).toEqual(snapshot)

      // A finished task freezes its checklist; reopening gives it back.
      expect((await tool('e1', 'accept_task', { task_id: task.id })).isError).toBeUndefined()
      expect((await tool('e1', 'change_status', { task_id: task.id, status: 'done' })).isError).toBeUndefined()
      await acceptResult(task.id)
      for (const who of ['e1', 'm1'] as const) {
        for (const [name, args] of [
          ['checklist_add', { task_id: task.id, text: 'Поздно' }],
          ['checklist_update', { item_id: anItem!.id, done: false }],
          ['checklist_remove', { item_id: anItem!.id }],
        ] as const) {
          const result = await tool(who, name, args)
          expect(result.structuredContent, `${who} ${name}`).toMatchObject({ code: 'forbidden', category: 'forbidden' })
        }
      }
      expect(await itemsOf(task.id)).toEqual(snapshot)
      expect((await tool('m1', 'change_status', { task_id: task.id, status: 'in_progress', comment: 'Не хватает пункта' })).isError).toBeUndefined()
      expect((await tool('e1', 'checklist_add', { task_id: task.id, text: 'Теперь можно' })).isError).toBeUndefined()
    })

    it('hides the checklist of tasks outside the member visibility', async () => {
      const secret = await create('m2', { title: 'Секрет второго отдела', responsible: 'e3' })
      const added = await tool('m2', 'checklist_add', { task_id: secret.id, text: 'Тайный пункт' })
      const itemId = added.structuredContent!.item.id as string
      const snapshot = await itemsOf(secret.id)

      // e1 works in the other branch of the company.
      for (const [name, args] of [
        ['checklist_add', { task_id: secret.id, text: 'Подсказка' }],
        ['checklist_update', { item_id: itemId, done: true }],
        ['checklist_update', { item_id: itemId, text: 'Взлом' }],
        ['checklist_remove', { item_id: itemId }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.isError, name).toBe(true)
        expect(result.structuredContent, name).toMatchObject({ code: 'not_found', category: 'not_found' })
        expect(text(result), name).not.toContain('Тайный пункт')
      }
      expect(await itemsOf(secret.id)).toEqual(snapshot)

      // The one who may see it can.
      expect((await tool('e3', 'checklist_update', { item_id: itemId, done: true })).structuredContent!.checklist).toEqual({ done: 1, total: 1 })

      // Not an id at all, or nobody's id: just «не найдено», not a crash.
      for (const id of ['12', randomUUID()]) {
        for (const name of ['checklist_update', 'checklist_remove']) {
          const result = await tool('e1', name, { item_id: id, done: true })
          expect(result.structuredContent, `${name} ${id}`).toMatchObject({ code: 'not_found', category: 'not_found', field: 'item_id' })
        }
        expect((await tool('e1', 'checklist_add', { task_id: id, text: 'Никуда' })).structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
      }
    })
  })

  describe('comments', () => {
    it('edits and deletes an own comment; the task card follows', async () => {
      const task = await create('m1', { title: 'Правка комментариев', responsible: 'e1' })
      const id = await comment('e1', task.id, 'Первая версия')

      const edited = await tool('e1', 'edit_comment', { comment_id: id, text: '  Вторая версия  ' })
      expect(edited.isError, text(edited)).toBeUndefined()
      expect(text(edited)).toBe('Комментарий исправлен.')
      expect(edited.structuredContent!.comment).toMatchObject({ id, task_id: task.id, author: 'E1 Тестов', text: 'Вторая версия', via: 'нейросеть' })
      expect(Date.parse(edited.structuredContent!.comment.edited_at)).not.toBeNaN()
      expect(Object.keys(edited.structuredContent!.comment).sort()).toEqual(['author', 'created_at', 'edited_at', 'files', 'id', 'task_id', 'text', 'via'])

      // The app shows the edit with its mark.
      const page = (await mcp.company.call('m1', 'GET', `/api/chats/${task.id}/messages`)).json()
      const shown = page.messages.find((m: { id: string }) => m.id === id)
      expect(shown).toMatchObject({ body: 'Вторая версия', via: 'нейросеть' })
      expect(shown.editedAt).not.toBeNull()
      const card = text(await tool('m1', 'get_task', { task_id: task.id }))
      expect(card).toContain('Вторая версия')
      expect(card).not.toContain('Первая версия')

      // The same text again is not a new edit.
      const same = await tool('e1', 'edit_comment', { comment_id: id, text: 'Вторая версия' })
      expect(text(same)).toBe('Комментарий не изменён: текст тот же.')
      expect(same.structuredContent!.comment.edited_at).toBe(edited.structuredContent!.comment.edited_at)

      const removed = await tool('e1', 'delete_comment', { comment_id: id })
      expect(removed.isError, text(removed)).toBeUndefined()
      expect(removed.structuredContent).toEqual({ deleted: true, comment_id: id, task_id: task.id })
      expect(text(removed)).toBe('Комментарий удалён.')
      const row = await message(id)
      expect(row.body).toBe('')
      expect(row.deletedAt).not.toBeNull()
      expect(text(await tool('m1', 'get_task', { task_id: task.id }))).not.toContain('Вторая версия')

      // A deleted comment stays deleted.
      for (const [name, args] of [
        ['edit_comment', { comment_id: id, text: 'Воскресить' }],
        ['delete_comment', { comment_id: id }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.structuredContent, name).toMatchObject({ code: 'forbidden', category: 'forbidden' })
        expect(text(result), name).toMatch(/уже удалено/)
      }
      expect((await message(id)).body).toBe('')
    })

    it('does not let anyone touch a comment of somebody else', async () => {
      const task = await create('m1', { title: 'Чужие комментарии', responsible: 'e1', coexecutors: ['e2'] })
      const id = await comment('e1', task.id, 'Слова исполнителя')
      // The author of the task, a coexecutor and the owner see the chat; none of them wrote it.
      for (const who of ['m1', 'e2', 'o'] as const) {
        for (const [name, args] of [
          ['edit_comment', { comment_id: id, text: `Правка от ${who}` }],
          ['delete_comment', { comment_id: id }],
        ] as const) {
          const result = await tool(who, name, args)
          expect(result.isError, `${who} ${name}`).toBe(true)
          expect(result.structuredContent, `${who} ${name}`).toMatchObject({ code: 'forbidden', category: 'forbidden', retryable: false })
        }
      }
      const row = await message(id)
      expect(row.body).toBe('Слова исполнителя')
      expect(row.deletedAt).toBeNull()
      expect(row.editedAt).toBeNull()
    })

    it('refuses after 15 minutes, as the app does', async () => {
      const task = await create('m1', { title: 'Окно правки', responsible: 'e1' })
      const id = await comment('e1', task.id, 'Свежий комментарий')
      const minutesAgo = (minutes: number) => db().update(messages).set({ createdAt: new Date(Date.now() - minutes * 60_000) }).where(eq(messages.id, id))

      // Still inside the window.
      await minutesAgo(14)
      const inside = await tool('e1', 'edit_comment', { comment_id: id, text: 'Успел поправить' })
      expect(inside.isError, text(inside)).toBeUndefined()

      await minutesAgo(16)
      for (const [name, args] of [
        ['edit_comment', { comment_id: id, text: 'Опоздал' }],
        ['delete_comment', { comment_id: id }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.isError, name).toBe(true)
        expect(result.structuredContent, name).toMatchObject({ code: 'forbidden', category: 'forbidden' })
        expect(text(result), name).toMatch(/15 минут/)
      }
      const row = await message(id)
      expect(row.body).toBe('Успел поправить')
      expect(row.deletedAt).toBeNull()
    })

    it('does not touch messages of the general chat, groups and direct chats', async () => {
      const ids = mcp.company.ids
      const general = (await mcp.company.call('e1', 'POST', '/api/chats/general/messages', { body: 'В общий чат' })).json()
      const group = (await mcp.company.call('e1', 'POST', '/api/chats', { title: 'Своя группа', memberIds: [ids.e2] })).json()
      const inGroup = (await mcp.company.call('e1', 'POST', `/api/chats/${group.id}/messages`, { body: 'В группу' })).json()
      const direct = (await mcp.company.call('e1', 'POST', '/api/chats/direct', { userId: ids.e2 })).json()
      const inDirect = (await mcp.company.call('e1', 'POST', `/api/chats/${direct.id}/messages`, { body: 'Лично' })).json()

      for (const sent of [general, inGroup, inDirect]) {
        expect(sent.id, JSON.stringify(sent)).toEqual(expect.any(String))
        for (const [name, args] of [
          ['edit_comment', { comment_id: sent.id, text: 'Правка через нейросеть' }],
          ['delete_comment', { comment_id: sent.id }],
        ] as const) {
          const result = await tool('e1', name, args)
          expect(result.isError, `${sent.body} ${name}`).toBe(true)
          expect(result.structuredContent, `${sent.body} ${name}`).toMatchObject({ code: 'not_found', category: 'not_found', field: 'comment_id' })
        }
        const row = await message(sent.id)
        expect(row.body).toBe(sent.body)
        expect(row.deletedAt).toBeNull()
        expect(row.editedAt).toBeNull()
      }
      // The rule is the assistant's: in the app the author may still change the message.
      expect((await mcp.company.call('e1', 'PATCH', `/api/messages/${general.id}`, { body: 'Из приложения' })).statusCode).toBe(200)

      // Not an id at all, or nobody's id.
      for (const id of ['12', randomUUID()]) {
        expect((await tool('e1', 'edit_comment', { comment_id: id, text: 'Нет такого' })).structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
        expect((await tool('e1', 'delete_comment', { comment_id: id })).structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
      }
    })

    it('hides comments of tasks outside the member visibility', async () => {
      const secret = await create('m2', { title: 'Секрет второго отдела (чат)', responsible: 'e3' })
      const id = await comment('e3', secret.id, 'Тайное слово')
      for (const [name, args] of [
        ['edit_comment', { comment_id: id, text: 'Взлом' }],
        ['delete_comment', { comment_id: id }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.isError, name).toBe(true)
        expect(result.structuredContent, name).toMatchObject({ code: 'not_found', category: 'not_found' })
        expect(text(result), name).not.toContain('Тайное слово')
      }
      expect((await message(id)).body).toBe('Тайное слово')
      // The author of the comment may.
      expect((await tool('e3', 'edit_comment', { comment_id: id, text: 'Своё слово' })).isError).toBeUndefined()
    })

    it('keeps the submission comment in history and notifies the author without treating it as a result', async () => {
      const task = await create('m1', { title: 'Отчёт по заявкам', responsible: 'e1' })
      expect((await tool('e1', 'accept_task', { task_id: task.id })).isError).toBeUndefined()
      const done = await tool('e1', 'change_status', { task_id: task.id, status: 'done', comment: 'Готово, акт приложен' })
      expect(done.isError, text(done)).toBeUndefined()

      expect(done.structuredContent!.task.status).toBe('review')
      const [event] = await events(task.id, 'task_submitted')
      expect(event!.payload).toMatchObject({ comment: 'Готово, акт приложен', resultComment: null, reviewRequired: true, via: 'нейросеть' })
      const closed = await db()
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, mcp.company.ids.m1), eq(notifications.taskId, task.id), eq(notifications.event, 'review')))
      expect(closed).toHaveLength(1)
      expect(closed[0]!.payload).toMatchObject({ title: expect.stringMatching(/^Результат сдан на проверку · /), body: '«Отчёт по заявкам»' })
    })

    it('closes the chat of a finished task for edits', async () => {
      const task = await create('m1', { title: 'Завершённая задача', responsible: 'e1' })
      const id = await comment('e1', task.id, 'Последнее слово')
      expect((await tool('e1', 'accept_task', { task_id: task.id })).isError).toBeUndefined()
      expect((await tool('e1', 'change_status', { task_id: task.id, status: 'done' })).isError).toBeUndefined()
      await acceptResult(task.id)
      for (const [name, args] of [
        ['edit_comment', { comment_id: id, text: 'Передумал' }],
        ['delete_comment', { comment_id: id }],
      ] as const) {
        const result = await tool('e1', name, args)
        expect(result.structuredContent, name).toMatchObject({ code: 'forbidden', category: 'forbidden' })
      }
      const row = await message(id)
      expect(row.body).toBe('Последнее слово')
      expect(row.deletedAt).toBeNull()
    })
  })
})
