import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TaskView } from '../workspace'
import { BoardView } from './BoardView'

function board(completed: boolean) {
  const views = (['review', 'done'] as const).map(status => ({
    task: { id: status, status, title: 'task-' + status, priority: 'medium', commentCount: 0 },
    author: { role: 'owner' }, progress: { total: 0 }, coexecutors: [], responsibles: [],
  } as unknown as TaskView))
  return renderToStaticMarkup(createElement(BoardView, {
    views,
    onOpen: () => undefined,
    finished: completed ? { windowOnly: false, more: null } : undefined,
  }))
}

describe('Kanban columns', () => {
  it('renders the only matching open task even when it is on review', () => {
    const html = board(false)
    expect([...html.matchAll(/data-column="(\w+)"/g)].map(m => m[1])).toEqual(['new', 'in_progress', 'review'])
    expect(html).toContain('На проверке')
    expect(html).toContain('>task-review<')
    expect(html).not.toContain('>task-done<')
  })

  it('adds completed work after review only on request', () => {
    const html = board(true)
    expect([...html.matchAll(/data-column="(\w+)"/g)].map(m => m[1])).toEqual(['new', 'in_progress', 'review', 'done'])
    expect(html).toContain('>task-review<')
    expect(html).toContain('>task-done<')
  })
})
