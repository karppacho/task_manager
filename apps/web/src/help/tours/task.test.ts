import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ATTACHMENT_MAX_BYTES,
  HELP_CATALOG,
  MESSAGE_EDIT_WINDOW_MS,
  PING_COOLDOWN_MINUTES,
  PRIORITY_LABELS,
  TASK_STATUS_LABELS,
} from '@task-manager/shared/model'
import { availabilityOf, pickTour } from '../engine/route'
import { everyTourContext, fakeTourContext } from '../engine/testing'
import { anchorNames, type TourContext, type TourDefinition } from '../engine/types'
import { TOURS } from './index'
import { IN_OPEN_TASK } from './steps'
import { taskTours } from './task'
import { tasksTours } from './tasks'

/** The thirteen questions about working with the card of a task. */
const WORK_TOURS = [
  'work-overview',
  'work-accept',
  'work-decline',
  'work-due-request',
  'work-complete',
  'work-files',
  'work-discuss',
  'work-history',
  'work-ping',
  'work-reopen-cancel',
  'work-edit',
  'work-due-decide',
  'work-declined-next',
]
/** Questions that are also about the form of a new task: the card has its variant (here), the form has its own (tasks.ts). */
const FORM_TOURS = ['create-coexecutors', 'create-hot', 'create-document', 'create-subtasks']
/** The conflict is told by the server when a task is saved; in the card there is only the request. */
const CARD_ONLY = ['create-hot-conflict']

const OPEN = { openTaskId: 'T-1' } as const

function tour(id: string): TourDefinition {
  const found = taskTours.find((candidate) => candidate.id === id)
  if (!found) throw new Error(`no tour ${id}`)
  return found
}
const stepsOf = (id: string, ctx: TourContext = fakeTourContext(OPEN)) => tour(id).steps(ctx)
const ids = (id: string) => stepsOf(id).map((step) => step.id)
const anchors = (id: string) => stepsOf(id).flatMap((step) => anchorNames(step))

describe('the tours of the open task card', () => {
  it('are the thirteen questions about the card and the five variants of the questions about fields, nothing else', () => {
    expect(taskTours.map((definition) => definition.id).sort()).toEqual([...WORK_TOURS, ...FORM_TOURS, ...CARD_ONLY].sort())
    const questions = new Map(HELP_CATALOG.map((item) => [item.id, item]))
    for (const definition of taskTours) expect(questions.get(definition.id)?.topic, definition.id).toBe('task')
    for (const id of [...WORK_TOURS, ...FORM_TOURS, ...CARD_ONLY]) expect(TOURS[id], id).toBeDefined()
  })

  it('give every step a title, a short text and a place on the card to point at, and tap nothing', () => {
    for (const definition of taskTours)
      for (const ctx of everyTourContext()) {
        const steps = definition.steps(ctx)
        expect(steps.length, definition.id).toBeGreaterThan(0)
        // The overview lists every place the card may have, open or finished: a card has at most eight of them.
        expect(steps.length, definition.id).toBeLessThanOrEqual(definition.id === 'work-overview' ? 12 : 3)
        for (const step of steps) {
          const where = `${definition.id}/${step.id}`
          // Every button of the card writes to the server or opens a form: a tour only explains. No step leaves the card.
          expect(step.kind, where).toBe('explain')
          expect(step.to, where).toBeUndefined()
          expect(step.title.trim(), where).not.toBe('')
          expect(step.title.length, where).toBeLessThanOrEqual(46)
          expect(step.body.trim(), where).not.toBe('')
          expect(step.body.length, where).toBeLessThanOrEqual(360)
          expect(anchorNames(step).length, where).toBeGreaterThan(0)
          for (const name of anchorNames(step)) expect(name, where).toMatch(/^task\./)
          // The way back into «Помощь» is the window the tour has just closed.
          expect(anchorNames(step), where).not.toContain('task.help-button')
        }
      }
  })

  it('are the same on a desktop and on a phone, for a worker, a head and an owner: the card is the person’s own, the steps check it', () => {
    for (const definition of taskTours) {
      const first = JSON.stringify(definition.steps(fakeTourContext(OPEN)))
      for (const ctx of everyTourContext()) expect(JSON.stringify(definition.steps(ctx)), definition.id).toBe(first)
    }
  })

  it('leave out what the card has not (ifPresent) and say why when nothing is left (fallback)', () => {
    // The one place every card has, the demo's too; a step anywhere else is a button or a block only some cards have, or one the
    // card has in two forms (open and finished).
    const EVERY_CARD = new Set(['task.head'])
    for (const definition of taskTours) {
      const steps = definition.steps(fakeTourContext(OPEN))
      for (const step of steps) expect(!!step.ifPresent, `${definition.id}/${step.id}`).toBe(!EVERY_CARD.has(anchorNames(step)[0]!))
      const alwaysThere = steps.some((step) => !step.ifPresent)
      expect(!!definition.fallback, definition.id).toBe(!alwaysThere)
      if (definition.fallback) {
        expect(definition.fallback.title.trim(), definition.id).not.toBe('')
        expect(definition.fallback.body.length, definition.id).toBeLessThanOrEqual(360)
      }
    }
  })
})

describe('when «Показать» is there', () => {
  it('is offered by the questions about the card over an open card, and says how to open it elsewhere', () => {
    for (const id of [...WORK_TOURS, ...CARD_ONLY]) {
      expect(tour(id).available?.(fakeTourContext(OPEN)), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext()), id).toBe(IN_OPEN_TASK)
      // Not from a section, not on a phone: only the card makes the difference.
      for (const ctx of everyTourContext()) expect(tour(id).available?.(ctx), id).toBe(ctx.openTaskId ? true : IN_OPEN_TASK)
    }
    expect(IN_OPEN_TASK).toContain('«?»')
  })

  it('is offered by the field variants over a card only, so that outside one the tour of the form (tasks.ts) runs', () => {
    for (const id of FORM_TOURS) {
      expect(tour(id).available?.(fakeTourContext(OPEN)), id).toBe(true)
      expect(tour(id).available?.(fakeTourContext()), id).toBe(false)
      for (const ctx of everyTourContext()) {
        const variants = TOURS[id]!
        // The card’s variant is the first; over a card it is the one that runs, elsewhere the form’s.
        expect(variants.map((variant) => variant.id), id).toEqual([id, id])
        expect(variants[0], id).toBe(tour(id))
        expect(variants[1], id).toBe(tasksTours.find((candidate) => candidate.id === id))
        expect(pickTour(variants, ctx), `${id} over ${ctx.openTaskId}`).toBe(ctx.openTaskId ? variants[0] : variants[1])
        expect(availabilityOf(variants, ctx), `${id} over ${ctx.openTaskId}`).toBe(true)
      }
    }
  })

  it('has no tour of the form for the conflict of «Горит»: outside a card the question only says how to start', () => {
    expect(TOURS['create-hot-conflict']).toEqual([tour('create-hot-conflict')])
    expect(availabilityOf(TOURS['create-hot-conflict'], fakeTourContext())).toBe(IN_OPEN_TASK)
    expect(availabilityOf(TOURS['create-hot-conflict'], fakeTourContext(OPEN))).toBe(true)
  })
})

describe('«Как работать с задачей?»', () => {
  it('goes through the card from top to bottom: the six steps of the specification (§8), and what only some cards have', () => {
    // Of the pairs «open / finished» a card has one: its due date, the block «Статус», the head of «Файлы», the field or the note of the chat.
    expect(ids('work-overview')).toEqual([
      'summary',
      'due',
      'due-done',
      'subtasks',
      'status',
      'status-done',
      'ping',
      'checklist',
      'files',
      'files-read',
      'discussion',
      'discussion-read',
    ])
    expect(anchors('work-overview')).toEqual([
      'task.head',
      'task.due',
      'task.due-done',
      'task.subtasks',
      'task.status',
      'task.status-done',
      'task.ping',
      'task.checklist',
      'task.files',
      'task.files-read',
      'task.composer',
      'task.chat-readonly',
    ])
  })

  it('has the read variant for a finished card (§8): the same places, the texts of a card nothing can be changed on', () => {
    const body = (id: string) => stepsOf('work-overview').find((step) => step.id === id)!.body
    // An open card promises the buttons; a finished one does not.
    for (const id of ['due', 'status', 'files']) expect(body(id), id).toMatch(/«Попросить перенос срока»|«Взять в работу»|«Прикрепить»/)
    for (const id of ['due-done', 'status-done', 'files-read']) expect(body(id), id).not.toMatch(/«Попросить перенос срока»|«Взять в работу»|«Завершить»|«Прикрепить»/)
    // The code puts the one or the other anchor, by the state of the task.
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
    expect(read('../../components/InlineFields.tsx')).toContain("task.status === 'done' ? DUE.done.anchor : DUE.open.anchor")
    expect(read('../../components/LiveTask.tsx')).toContain("task.status === 'done' ? STATUS.done.anchor : STATUS.open.anchor")
    expect(read('../../attachments/Attachments.tsx')).toContain('canUpload ? FILES.open.anchor : FILES.read.anchor')
  })

  it('follows the order in which the card draws its blocks', () => {
    const live = readFileSync(new URL('../../components/LiveTask.tsx', import.meta.url), 'utf8')
    // The blocks of the real card, as LiveTask returns them (the first mention of each is its place in the return).
    const drawn = ['Subtasks', 'StatusActions', 'PingReminder', 'Checklist', 'Attachments', 'ChatPanel', 'History'].map((block) => live.search(new RegExp(`<${block}[\\s/]`)))
    expect(drawn.every((place) => place > 0)).toBe(true)
    expect(drawn).toEqual([...drawn].sort((a, b) => a - b))
    const panel = readFileSync(new URL('../../components/TaskPanel.tsx', import.meta.url), 'utf8')
    expect(panel.indexOf('data-help="task.head"')).toBeLessThan(panel.indexOf('<LiveTask'))
  })

  it('has a step for a finished card too: the note that the chat is for reading stands where the field of a message was', () => {
    expect(anchors('work-discuss')).toEqual(['task.composer', 'task.composer', 'task.chat-readonly'])
    expect(anchors('work-overview').slice(-2)).toEqual(['task.composer', 'task.chat-readonly'])
  })
})

describe('the buttons of the card', () => {
  it('«Взять в работу» and «Отказаться» for the responsible of a task that waits', () => {
    expect(anchors('work-accept')).toEqual(['task.accept', 'task.decline'])
    expect(anchors('work-decline')).toEqual(['task.decline'])
    expect(tour('work-accept').fallback?.body).toContain('«Взять в работу»')
    expect(tour('work-decline').fallback?.body).toContain('«Отказаться»')
  })

  it('«Завершить», and what holds it: a document that is not there, the subtasks that are open', () => {
    expect(anchors('work-complete')).toEqual(['task.complete', 'task.need-document', 'task.subtasks-open'])
  })

  it('«Вернуть в работу» on a finished task, «Отменить» on one that is not: a person sees one of the two', () => {
    expect(anchors('work-reopen-cancel')).toEqual(['task.reopen', 'task.cancel'])
  })

  it('«Напомнить»: the cooldown of the text is the one of the server', () => {
    expect(anchors('work-ping')).toEqual(['task.ping'])
    expect(stepsOf('work-ping')[0]!.body).toContain(`${PING_COOLDOWN_MINUTES} минут`)
  })

  it('the request for a later date, and the answer to it', () => {
    expect(anchors('work-due-request')).toEqual(['task.request-due', 'task.due', 'task.due-done'])
    expect(anchors('work-due-decide')).toEqual(['task.decide-due'])
    // The rules of the request stand on the due date every card has, open or finished: whoever has no button learns here why.
    const [, rules] = stepsOf('work-due-request')
    expect(rules).toMatchObject({ id: 'due-rules', anchor: ['task.due', 'task.due-done'], ifPresent: true })
    expect(rules!.body).toContain('завершённой')
  })

  it('the pencils: the title, the responsible, the due date; the coexecutors and the priority have a tour of their own', () => {
    expect(anchors('work-edit')).toEqual(['task.edit-title', 'task.edit-responsible', 'task.edit-due'])
    expect(anchors('create-coexecutors')).toEqual(['task.edit-coexecutors'])
    expect(anchors('create-hot')).toEqual(['task.edit-priority'])
  })

  it('the refusal of the responsible: the plaque, and what the author can do about it', () => {
    expect(anchors('work-declined-next')).toEqual(['task.decline-banner', 'task.decline-actions'])
  })

  it('the request «Горит» from either side: waiting for the answer, or answering', () => {
    expect(anchors('create-hot-conflict')).toEqual(['task.hot-wait', 'task.hot-answer'])
  })

  it('the document and the subtasks of the card', () => {
    expect(anchors('create-document')).toEqual(['task.document'])
    expect(anchors('create-subtasks')).toEqual(['task.add-subtask', 'task.checklist-add'])
  })
})

describe('the blocks of the card', () => {
  it('«Файлы»: «Прикрепить», then who adds and removes; the size is the one of the server', () => {
    expect(anchors('work-files')).toEqual(['task.attach', 'task.files', 'task.files-read'])
    expect(stepsOf('work-files')[0]!.body).toContain(`${Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)} МБ`)
  })

  it('«Обсуждение»: the field for a message is lit, never entered; the time to change a message is the one of the server', () => {
    const [write] = stepsOf('work-discuss')
    expect(write!.body).toContain(`${MESSAGE_EDIT_WINDOW_MS / 60_000} минут`)
    expect(write!.body).toContain('«Сообщение»')
    expect(stepsOf('work-discuss').map((step) => step.kind)).toEqual(['explain', 'explain', 'explain'])
  })

  it('«История»', () => {
    expect(anchors('work-history')).toEqual(['task.history'])
    expect(stepsOf('work-history')[0]!.body).toContain('10 записей')
  })
})

describe('the anchors of the card in the code', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

  it('a pencil’s row, and the request to answer, carry an anchor only for those who have the pencil or the answer', () => {
    // Static names would put the anchor on every card: the tour would light a pencil that is not there.
    const inline = read('../../components/InlineFields.tsx')
    expect(inline).not.toMatch(/data-help="task\.edit-/)
    for (const name of ['title', 'responsible', 'coexecutors', 'due', 'priority']) expect(inline, name).toContain(`PENCIL.${name}.anchor`)
    expect(read('../../components/LiveTask.tsx')).toContain('allowed.decideDueRequest ? DECIDE_DUE.anchor : undefined')
    expect(read('../../components/HotRequests.tsx')).toContain('canAnswer ? ANSWER.anchor : undefined')
    expect(read('../../components/LiveTask.tsx')).not.toMatch(/data-help="task\.decide-due"/)
    expect(read('../../components/HotRequests.tsx')).not.toMatch(/data-help="task\.hot-answer"/)
  })

  it('the chat of the card has its anchors, the chat pages have none', () => {
    const chat = read('../../chat/ChatPanel.tsx')
    expect(chat).toContain('inTask ? TASK_CHAT.composer.anchor : undefined')
    expect(chat).toContain('inTask ? TASK_CHAT.note.anchor : undefined')
    expect(read('../../components/LiveTask.tsx')).toMatch(/<ChatPanel [^>]*\binTask\b/)
    for (const page of ['../../chat/GeneralChatPage.tsx', '../../chat/GroupChatView.tsx']) expect(read(page), page).not.toMatch(/\binTask\b/)
  })
})

describe('the texts follow the card', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  // Everything a person can read on the card and in its chat and files, and the labels the model gives statuses and priorities.
  const SCREEN = [
    '../../components/TaskPanel.tsx',
    '../../components/LiveTask.tsx',
    '../../components/InlineFields.tsx',
    '../../components/TaskParts.tsx',
    '../../components/PingReminder.tsx',
    '../../components/HotRequests.tsx',
    '../../components/TaskForm.tsx',
    '../../components/ResponsibleEditor.tsx',
    '../../attachments/Attachments.tsx',
    '../../chat/ChatPanel.tsx',
    '../../chat/Composer.tsx',
  ]
    .map(read)
    .concat(Object.values(TASK_STATUS_LABELS), Object.values(PRIORITY_LABELS))
    .join('\n')
  // Not names as they stand on the card: the same words in another case («в «Истории»», «файл из «Обсуждения»»), and the title of the
  // notification the server sends to the responsible.
  const NOT_LABELS = new Set(['Истории', 'Обсуждения', 'Напоминание'])

  const allTexts = (): string[] => {
    const texts: string[] = []
    for (const definition of taskTours) {
      for (const step of definition.steps(fakeTourContext(OPEN))) texts.push(step.title, step.body)
      if (definition.fallback) texts.push(definition.fallback.title, definition.fallback.body)
    }
    return texts
  }

  it('quote only names that stand on the card', () => {
    const unknown = new Set<string>()
    for (const text of allTexts()) for (const match of text.matchAll(/«([^»]+)»/g)) if (!NOT_LABELS.has(match[1]!) && !SCREEN.includes(match[1]!)) unknown.add(match[1]!)
    expect([...unknown]).toEqual([])
  })

  it('speak plainly: no names of the code, the quotes are closed', () => {
    for (const text of allTexts()) {
      expect(text).not.toMatch(/\b(API|data-help|anchor|task\.|nav\.|create\.)/)
      expect((text.match(/«/g) ?? []).length, text).toBe((text.match(/»/g) ?? []).length)
    }
  })
})
