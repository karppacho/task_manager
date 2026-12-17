import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { allowedActions, type Task, type TaskDetailsDto, type TaskEventDto } from '@task-manager/shared/model'
import { makeTask } from '../../../../packages/shared/src/model/testing'
import { mockApi } from '../api/mock'
import { buildLookup } from '../workspace'
import { currentSubmissionEvent, TaskResult } from './TaskResult'
import { eventNote } from './LiveTask'
import { newTaskValues, taskValues, toCreateInput, toUpdateInput } from './TaskForm'

const submitted = (id: string, actorId: string, at = '2026-11-11T10:00:00Z'): TaskEventDto => ({ id, actorId, at, type: 'task_submitted', payload: { resultComment: 'Исторический общий результат' } })
const details = (events: TaskEventDto[], eventId: string): TaskDetailsDto => ({ task: { lastSubmittedAt: '2026-11-11T10:00:00Z' }, currentSubmission: { eventId, submittedAt: '2026-11-11T10:00:00Z' }, events } as TaskDetailsDto)

describe('task result presentation and form adapters', () => {
  it('shows current return feedback above resubmission and ignores old feedback for other states or viewers', async () => {
    const workspace = await mockApi.loadWorkspace()
    const lookup = buildLookup(workspace, new Date('2026-11-20T09:00:00Z'))
    const viewer = workspace.me
    const task = makeTask({ status: 'in_progress', responsibleId: viewer.id })
    const card: TaskDetailsDto = {
      task, events: [], parent: null, subtasks: [], checklist: [], hotRequests: [], pendingDueRequest: null,
      allowedActions: allowedActions(viewer, task, { org: lookup.org }), currentReturnReason: 'Добавьте срок',
    }
    const render = (details: TaskDetailsDto) => renderToStaticMarkup(createElement(TaskResult, {
      details, viewer, lookup, refresh: async () => {},
    }))
    const markup = render(card)
    expect(markup).toContain('Что нужно доработать')
    expect(markup).toContain('Добавьте срок')
    expect(markup.indexOf('Добавьте срок')).toBeLessThan(markup.indexOf('>Завершить<'))
    expect(render({ ...card, currentReturnReason: undefined })).not.toContain('Что нужно доработать')
    expect(render({ ...card, task: { ...task, status: 'new' } })).not.toContain('Добавьте срок')
    expect(render({ ...card, allowedActions: { ...card.allowedActions, complete: false } })).not.toContain('Добавьте срок')
  })
  it('binds the current author to the current event even after responsible reassignment', () => {
    const history = [submitted('old', 'former'), submitted('current', 'submitter')]
    expect(currentSubmissionEvent(details(history, 'current'))?.actorId).toBe('submitter')
    expect(eventNote(history[0])).toBe('Исторический общий результат')
  })
  it('does not pretend an older event is the current submission when the history page omits it', () => {
    expect(currentSubmissionEvent(details([submitted('old', 'former')], 'outside-page'))).toBeUndefined()
  })
  it('keeps return comments and result text in their own immutable events', () => {
    expect(eventNote({ ...submitted('returned', 'reviewer'), type: 'task_returned', payload: { comment: 'Уточните стоимость' } })).toBe('Уточните стоимость')
  })
  it('round-trips the result requirement independently of the document requirement', () => {
    const before = { ...newTaskValues('responsible'), title: 'Задача', requireResultComment: false, requiresDocument: false }
    expect(toCreateInput({ ...before, requireResultComment: true })).toMatchObject({ requireResultComment: true, requiresDocument: false })
    expect(toUpdateInput(before, { ...before, requireResultComment: true })).toEqual({ requireResultComment: true })
    expect(toUpdateInput({ ...before, requireResultComment: true }, before)).toEqual({ requireResultComment: false })
    expect(taskValues({ ...before, requireResultComment: true, dueTime: null } as unknown as Task).requireResultComment).toBe(true)
  })
})
