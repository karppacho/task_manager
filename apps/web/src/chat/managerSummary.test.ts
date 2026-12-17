import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChatDto, ManagerSummaryPayload, ManagerSummaryTask } from '@task-manager/shared/model'
import { chatTitle, lastMessagePreview, otherPerson } from './groupChats'
import { ManagerSummaryMessage } from './ManagerSummaryMessage'

const anna = { id: 'a', name: 'Анна Орлова' }
const boris = { id: 'b', name: 'Борис Лукин' }
const task: ManagerSummaryTask = {
  taskId: 't1', title: 'Проверить отчёты', assignees: [anna, boris],
  personal: true, authorName: 'Ирина', completedAt: '2026-11-13T15:01:00Z',
  result: 'Проверены отчёты двух офисов', events: [
    { at: '2026-11-13T14:00:00Z', text: 'В работе' }, { at: '2026-11-13T15:01:00Z', text: 'Завершено' },
  ],
}
const week: ManagerSummaryPayload = {
  period: 'week', from: '2026-11-16', to: '2026-11-20', scheduledAt: '2026-11-20T15:00:00Z', tasks: [task],
}
const render = (summary: ManagerSummaryPayload) => renderToStaticMarkup(createElement(ManagerSummaryMessage, { summary }))

describe('manager summary messages', () => {
  it('counts a shared task for both people, details it once and lists personal assignments first', () => {
    const html = render({ ...week, tasks: [{ ...task, taskId: 't2', title: 'Подготовить акт', personal: false, assignees: [anna] }, task, task] })
    expect(html).toContain('Завершено за период — 2')
    expect(html).toContain('Анна Орлова — 2')
    expect(html).toContain('Борис Лукин — 1')
    expect(html.match(/>Проверить отчёты</g)).toHaveLength(1)
    expect(html.indexOf('<h4>Поставил лично</h4>')).toBeLessThan(html.indexOf('<h4>Анна Орлова</h4>'))
    expect(html).toContain('Анна Орлова, Борис Лукин')
    expect(html).toContain('Проверены отчёты двух офисов')
    expect(html).toContain('13.11 — В работе → 13.11 — Завершено')
  })

  it('marks carryover by Moscow date only in a weekly report', () => {
    expect(render(week)).toContain('После прошлой сводки')
    expect(render({ ...week, tasks: [{ ...task, completedAt: '2026-11-15T21:00:00Z' }] })).not.toContain('После прошлой сводки')
    const month = render({ ...week, period: 'month', from: '2026-11-01' })
    expect(month).toContain('Ноябрь 2026')
    expect(month).not.toContain('После прошлой сводки')
  })

  it('keeps an empty report short and includes the year when the week crosses years', () => {
    const html = render({ ...week, from: '2026-12-28', to: '2027-01-01', tasks: [] })
    expect(html).toContain('За этот период завершённых задач нет.')
    expect(html).not.toContain('Завершено по исполнителям')
    expect(html).toMatch(/28\sдекабря\s2026 – 1\sянваря 2027/)
  })

  it('gives the personal feed its own title and preview even without a partner in the directory', () => {
    const chat: ChatDto = {
      id: 'chat', kind: 'summaries', title: null, createdBy: 'me', memberIds: ['me'],
      createdAt: week.scheduledAt, closedAt: null, deletedAt: null,
      lastMessage: { authorId: null, body: 'Недельная сводка', createdAt: week.scheduledAt },
      allowed: { write: false, manage: false, leave: false, restore: false },
    }
    expect(chatTitle(chat, 'me', new Map())).toBe('Сводки Task manager')
    expect(otherPerson(chat, 'me', new Map())).toBeUndefined()
    expect(lastMessagePreview(chat, 'me', new Map())).toBe('Недельная сводка')
  })
})
