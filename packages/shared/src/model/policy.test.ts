import { describe, expect, it } from 'vitest'
import {
  allowedActions,
  canAssign,
  canCloseWithSubtasks,
  canCreateSubtask,
  canSee,
  checkDecline,
  checkHotLimit,
  checkTransition,
  openSubtasks,
  ownerNotice,
  subtasksWithoutDocument,
  type AllowedActions,
  type PolicyResult,
  type VisibilityContext,
} from './policy'
import {
  ACTORS,
  author,
  coexecutor,
  COMPANY,
  COMPANY_ORG,
  FLAT_ORG,
  makeTask,
  owner,
  person,
  responsible,
  stranger,
  type ActorName,
} from './testing'
import { TASK_EVENTS, type Actor, type TaskEvent } from './types'

const OK: PolicyResult = { ok: true }
const FORBIDDEN: PolicyResult = { ok: false, code: 'forbidden' }
const INVALID: PolicyResult = { ok: false, code: 'invalid_transition' }
const NO_COMMENT: PolicyResult = { ok: false, code: 'comment_required' }
const NO_DOCUMENT: PolicyResult = { ok: false, code: 'document_required' }

const NAMES = Object.keys(ACTORS) as ActorName[]
/** Everyone under the owner: the participant rules on their own. */
const FLAT: VisibilityContext = { org: FLAT_ORG }
const IN_COMPANY: VisibilityContext = { org: COMPANY_ORG }
const member = (id: string): Actor => ({ id, role: 'member', isAdmin: false })
const DECLINED = { declinedAt: '2026-10-27T09:00:00.000Z', declineComment: 'Не успею' }

describe('personal task visibility', () => {
  const reader: Actor = {
    ...stranger, rights: ['edit_tasks', 'set_hot'],
    taskVisibilityScope: { unitIds: ['sales'], officeIds: ['mitino'] },
  }

  it.each([{ audienceUnitIds: ['sales'] }, { audienceOfficeIds: ['mitino'] }])('reads an open task addressed to %j', audience => {
    const task = makeTask({ visibility: 'open', ...audience })
    expect(canSee(reader, task, FLAT)).toBe(true)
    expect(Object.values(allowedActions(reader, task, FLAT)).some(Boolean)).toBe(false)
    expect(allowedActions({ ...reader, id: task.authorId }, task, FLAT).edit).toBe(true)
  })

  it.each(['private', 'legacy'] as const)('does not broaden %s visibility even with matching audience IDs', visibility => {
    expect(canSee(reader, makeTask({ visibility, audienceOfficeIds: ['mitino'] }), FLAT)).toBe(false)
  })

  it('does not match an unrelated open task or propagate from a visible parent', () => {
    const parent = makeTask({ id: 'parent', visibility: 'open', audienceUnitIds: ['sales'] })
    const child = makeTask({ parentId: parent.id, visibility: 'open', audienceUnitIds: ['support'] })
    expect(canSee(reader, parent, FLAT)).toBe(true)
    expect(canSee(reader, child, { ...FLAT, parent })).toBe(false)
  })
})

describe('canSee: participants', () => {
  const task = makeTask()

  it.each<[ActorName, boolean]>([
    ['owner', true],
    ['author', true],
    ['responsible', true],
    ['coexecutor', true],
    ['stranger', false],
  ])('%s -> %s', (name, expected) => {
    expect(canSee(ACTORS[name], task, FLAT)).toBe(expected)
  })

  it('owner sees a task without any participation', () => {
    expect(canSee(owner, makeTask({ authorId: 'x', responsibleId: 'y', coexecutorIds: [] }), FLAT)).toBe(true)
  })

  it('an administrator sees everything', () => {
    const admin: Actor = { id: 'stranger', role: 'member', isAdmin: true }
    expect(canSee(admin, makeTask({ authorId: 'x', responsibleId: 'y', coexecutorIds: [] }), FLAT)).toBe(true)
  })

  describe('subtask through its parent', () => {
    const parent = makeTask({ id: 'p', authorId: 'boss', responsibleId: 'lead', coexecutorIds: ['helper'] })
    const subtask = makeTask({ id: 's', parentId: 'p', authorId: 'lead', responsibleId: 'worker', coexecutorIds: [] })

    it.each(['boss', 'lead', 'helper', 'worker'])('%s sees the subtask', (id) => {
      expect(canSee(member(id), subtask, { ...FLAT, parent })).toBe(true)
    })

    it('a parent participant does not see the subtask without the parent in context', () => {
      expect(canSee(member('boss'), subtask, FLAT)).toBe(false)
    })

    it('an outsider does not see the subtask', () => {
      expect(canSee(member('outsider'), subtask, { ...FLAT, parent })).toBe(false)
    })

    it('a parent in context grants nothing for a top-level task', () => {
      const topLevel = makeTask({ authorId: 'a', responsibleId: 'b', coexecutorIds: [] })
      expect(canSee(member('boss'), topLevel, { ...FLAT, parent })).toBe(false)
    })

    it.each(['legacy', 'open', 'private'] as const)('checks the actual parent before granting access to a %s task', (visibility) => {
      const sharedParent = { ...parent, responsibleIds: ['lead', 'other-lead'] }
      const child = { ...subtask, authorId: 'worker', visibility }
      for (const id of sharedParent.responsibleIds) {
        const ctx = { ...FLAT, parent: sharedParent }
        expect(canSee(member(id), child, ctx)).toBe(true)
        expect(canSee(member(id), { ...child, parentId: null }, ctx)).toBe(false)
        expect(canSee(member(id), { ...child, parentId: 'another-parent' }, ctx)).toBe(false)
      }
    })
  })

  describe('parent through its subtasks', () => {
    const parent = makeTask({ authorId: 'boss', responsibleId: 'lead', coexecutorIds: [] })

    it('a subtask assignee sees the parent', () => {
      expect(canSee(stranger, parent, { ...FLAT, subtaskParticipantIds: ['worker', stranger.id] })).toBe(true)
    })

    it('not listed -> hidden', () => {
      expect(canSee(stranger, parent, { ...FLAT, subtaskParticipantIds: ['worker'] })).toBe(false)
    })
  })
})

describe('canSee: the company tree', () => {
  const sees = (task: ReturnType<typeof makeTask>, ctx: Partial<VisibilityContext> = {}) =>
    COMPANY.map((p) => p.id).filter((id) => canSee(person(id), task, { ...IN_COMPANY, ...ctx }))

  it('D1 → E1: the branch above both, the owner and the admin', () => {
    const task = makeTask({ authorId: 'D1', responsibleId: 'E1', coexecutorIds: [] })
    expect(sees(task).sort()).toEqual(['ADM', 'D1', 'E1', 'M1', 'O'])
  })

  it('E3 → E1 across branches: both branches see it', () => {
    const task = makeTask({ authorId: 'E3', responsibleId: 'E1', coexecutorIds: [] })
    expect(sees(task).sort()).toEqual(['ADM', 'D1', 'D2', 'E1', 'E3', 'M1', 'M2', 'O'])
  })

  it('a coexecutor opens the task to their own branch only', () => {
    const task = makeTask({ authorId: 'O', responsibleId: 'D1', coexecutorIds: ['E3'] })
    const visible = sees(task)
    expect(visible).toEqual(expect.arrayContaining(['D2', 'M2', 'E3', 'D1']))
    expect(visible).not.toContain('M1')
    expect(visible).not.toContain('E1')
  })

  it('a disabled person still opens their tasks to their managers', () => {
    const task = makeTask({ authorId: 'X', responsibleId: 'X', coexecutorIds: [] })
    expect(sees(task)).toEqual(expect.arrayContaining(['M1', 'D1']))
    expect(sees(task)).not.toContain('E1')
  })

  describe('subtasks: a sibling subtask stays hidden', () => {
    const parent = makeTask({ id: 'P', authorId: 'D1', responsibleId: 'M1', coexecutorIds: [] })
    const mine = makeTask({ id: 'S', parentId: 'P', authorId: 'M1', responsibleId: 'E3', coexecutorIds: [] })
    const sibling = makeTask({ id: 'S2', parentId: 'P', authorId: 'M1', responsibleId: 'E1', coexecutorIds: [] })
    const parentCtx = { subtaskParticipantIds: ['M1', 'E3', 'E1'] }

    it.each([
      ['E3', true, true, false],
      ['M2', true, true, false],
      ['M1', true, true, true],
      ['E1', true, false, true],
      ['E2', false, false, false],
    ])('%s: parent %s, own subtask %s, sibling %s', (id, seesParent, seesMine, seesSibling) => {
      expect(canSee(person(id), parent, { ...IN_COMPANY, ...parentCtx })).toBe(seesParent)
      expect(canSee(person(id), mine, { ...IN_COMPANY, parent })).toBe(seesMine)
      expect(canSee(person(id), sibling, { ...IN_COMPANY, parent })).toBe(seesSibling)
    })
  })
})

describe('canAssign: own level or lower, never upwards', () => {
  const allowed = (actorId: string) => COMPANY.map((p) => p.id).filter((id) => canAssign(person(actorId), id, COMPANY_ORG))

  it.each<[string, string[], string[]]>([
    ['O', ['O', 'D1', 'D2', 'Z', 'M1', 'L2', 'E1', 'E2', 'M2', 'E3', 'ADM'], []],
    ['D1', ['D1', 'D2', 'Z', 'M1', 'L2', 'E1', 'E3'], ['O']],
    ['M1', ['M1', 'L2', 'M2', 'E1', 'E3'], ['O', 'D1', 'D2']],
    ['E1', ['E1', 'E2', 'E3', 'ADM'], ['M1', 'M2', 'D1']],
    ['L2', ['L2', 'M1', 'M2', 'E1'], ['D1', 'D2']],
    ['Z', ['Z', 'D1', 'D2'], ['O']],
    ['ADM', ['ADM', 'E1', 'E3'], ['M2', 'D2', 'O']],
  ])('%s', (actorId, yes, no) => {
    const result = allowed(actorId)
    expect(result).toEqual(expect.arrayContaining(yes))
    for (const id of no) expect(result).not.toContain(id)
  })

  it('never to a disabled or unknown person', () => {
    expect(canAssign(person('O'), 'X', COMPANY_ORG)).toBe(false)
    expect(canAssign(person('O'), 'nobody', COMPANY_ORG)).toBe(false)
  })
})

describe('canCreateSubtask', () => {
  const parent = makeTask({ status: 'in_progress' })

  it.each<[ActorName, boolean]>([
    ['owner', true],
    ['author', true],
    ['responsible', true],
    ['coexecutor', false],
    ['stranger', false],
  ])('%s on an open top-level task -> %s', (name, expected) => {
    expect(canCreateSubtask(ACTORS[name], parent, stranger.id, FLAT_ORG)).toBe(expected)
  })

  it('nobody but the owner assigns a subtask to the owner', () => {
    expect(canCreateSubtask(responsible, parent, owner.id, FLAT_ORG)).toBe(false)
    expect(canCreateSubtask(author, parent, owner.id, FLAT_ORG)).toBe(false)
    expect(canCreateSubtask(owner, parent, owner.id, FLAT_ORG)).toBe(true)
  })

  it('no nested subtasks, even for the owner', () => {
    const subtask = makeTask({ parentId: 'p', status: 'in_progress' })
    expect(canCreateSubtask(owner, subtask, stranger.id, FLAT_ORG)).toBe(false)
    expect(canCreateSubtask(responsible, subtask, stranger.id, FLAT_ORG)).toBe(false)
  })

  it('not under a done task', () => {
    const done = makeTask({ status: 'done' })
    expect(canCreateSubtask(owner, done, stranger.id, FLAT_ORG)).toBe(false)
    expect(canCreateSubtask(responsible, done, stranger.id, FLAT_ORG)).toBe(false)
  })

  it('allowed on a new parent', () => {
    expect(canCreateSubtask(responsible, makeTask({ status: 'new' }), stranger.id, FLAT_ORG)).toBe(true)
  })

  it('follows the tree: a manager may not hand a subtask upwards', () => {
    const top = makeTask({ authorId: 'D1', responsibleId: 'M1', coexecutorIds: [], status: 'in_progress' })
    expect(canCreateSubtask(person('M1'), top, 'E1', COMPANY_ORG)).toBe(true)
    expect(canCreateSubtask(person('M1'), top, 'D1', COMPANY_ORG)).toBe(false)
  })
})

describe('checkTransition', () => {
  const comment = 'Причина'

  describe('start (accept): new -> in_progress, the responsible only', () => {
    const task = makeTask({ status: 'new' })
    it.each<[ActorName, PolicyResult]>([
      ['owner', FORBIDDEN],
      ['author', FORBIDDEN],
      ['responsible', OK],
      ['coexecutor', FORBIDDEN],
      ['stranger', FORBIDDEN],
    ])('%s', (name, expected) => {
      expect(checkTransition(ACTORS[name], task, 'in_progress')).toEqual(expected)
    })

    it('not after declining it', () => {
      expect(checkTransition(responsible, makeTask({ ...DECLINED }), 'in_progress')).toEqual(FORBIDDEN)
    })

    it('a self-assigned task is started by its author', () => {
      expect(checkTransition(author, makeTask({ responsibleId: author.id }), 'in_progress')).toEqual(OK)
    })
  })

  describe.each(['new', 'in_progress'] as const)('complete: %s -> done', (from) => {
    const task = makeTask({ status: from })
    it.each<[ActorName, PolicyResult]>([
      ['owner', FORBIDDEN],
      ['author', FORBIDDEN],
      ['responsible', OK],
      ['coexecutor', FORBIDDEN],
      ['stranger', FORBIDDEN],
    ])('%s', (name, expected) => {
      expect(checkTransition(ACTORS[name], task, 'done')).toEqual(expected)
    })
  })

  it('a declined task is not completed by the one who declined it', () => {
    const task = makeTask({ ...DECLINED })
    expect(checkTransition(responsible, task, 'done')).toEqual(FORBIDDEN)
    expect(checkTransition(author, task, 'done')).toEqual(FORBIDDEN)
  })

  describe('document required', () => {
    const task = makeTask({ status: 'in_progress', requiresDocument: true })

    it.each<ActorName>(['responsible'])('%s cannot complete without an attachment', (name) => {
      expect(checkTransition(ACTORS[name], task, 'done')).toEqual(NO_DOCUMENT)
    })

    it('completes once something is attached', () => {
      expect(checkTransition(responsible, { ...task, attachmentCount: 1 }, 'done')).toEqual(OK)
    })

    it('a cancel does not need the document', () => {
      expect(checkTransition(author, task, 'done', { cancelled: true, comment })).toEqual(OK)
    })

    it('forbidden wins over document_required', () => {
      expect(checkTransition(coexecutor, task, 'done')).toEqual(FORBIDDEN)
    })
  })

  describe.each(['new', 'in_progress'] as const)('cancel from %s', (from) => {
    const task = makeTask({ status: from })
    it.each<[ActorName, PolicyResult]>([
      ['owner', OK],
      ['author', OK],
      ['responsible', FORBIDDEN],
      ['coexecutor', FORBIDDEN],
      ['stranger', FORBIDDEN],
    ])('%s with a comment', (name, expected) => {
      expect(checkTransition(ACTORS[name], task, 'done', { cancelled: true, comment })).toEqual(expected)
    })

    it.each([undefined, '', '   '])('comment %j is required', (empty) => {
      expect(checkTransition(author, task, 'done', { cancelled: true, comment: empty })).toEqual(NO_COMMENT)
      expect(checkTransition(owner, task, 'done', { cancelled: true, comment: empty })).toEqual(NO_COMMENT)
    })
  })

  it('cannot cancel a done task', () => {
    expect(checkTransition(owner, makeTask({ status: 'done' }), 'done', { cancelled: true, comment })).toEqual(INVALID)
  })

  it('cancelled flag only goes with done', () => {
    expect(checkTransition(owner, makeTask(), 'in_progress', { cancelled: true, comment })).toEqual(INVALID)
  })

  describe('reopen: done -> in_progress', () => {
    const task = makeTask({ status: 'done', completedAt: '2026-11-01T10:00:00.000Z' })
    it.each<[ActorName, PolicyResult]>([
      ['owner', OK],
      ['author', OK],
      ['responsible', FORBIDDEN],
      ['coexecutor', FORBIDDEN],
      ['stranger', FORBIDDEN],
    ])('%s with a comment', (name, expected) => {
      expect(checkTransition(ACTORS[name], task, 'in_progress', { comment })).toEqual(expected)
    })

    it.each([undefined, '', '  \n '])('comment %j is required', (empty) => {
      expect(checkTransition(author, task, 'in_progress', { comment: empty })).toEqual(NO_COMMENT)
      expect(checkTransition(owner, task, 'in_progress', { comment: empty })).toEqual(NO_COMMENT)
    })

    it('a cancelled task reopens the same way', () => {
      expect(checkTransition(author, { ...task, cancelled: true }, 'in_progress', { comment })).toEqual(OK)
    })
  })

  describe('invalid transitions', () => {
    it.each<[string, string]>([
      ['new', 'new'],
      ['in_progress', 'in_progress'],
      ['done', 'done'],
      ['in_progress', 'new'],
      ['done', 'new'],
    ])('%s -> %s', (from, to) => {
      for (const name of NAMES) {
        const task = makeTask({ status: from as 'new' })
        expect(checkTransition(ACTORS[name], task, to as 'new', { comment })).toEqual(INVALID)
      }
    })
  })

  describe('subtask: only its assignee submits it', () => {
    // Created by the parent's responsible ('resp'), assigned to 'worker'.
    const worker = member('worker')
    const subtask = makeTask({ id: 's', parentId: 't1', authorId: responsible.id, responsibleId: worker.id, coexecutorIds: [], status: 'in_progress' })

    it.each<[Actor, PolicyResult]>([
      [worker, OK],
      [responsible, FORBIDDEN],
      [owner, FORBIDDEN],
      [author, FORBIDDEN],
    ])('%o', (actor, expected) => {
      expect(checkTransition(actor, subtask, 'done')).toEqual(expected)
    })
  })
})

describe('completing a task with subtasks', () => {
  const task = makeTask({ status: 'in_progress' })
  const sub = (over = {}) => makeTask({ id: 's1', parentId: task.id, status: 'in_progress', ...over })
  const open = [sub(), sub({ id: 's2', status: 'new' })]
  const closed = [sub({ id: 's3', status: 'done' })]
  const OPEN: PolicyResult = { ok: false, code: 'subtasks_open' }

  it('the responsible gets subtasks_open, with or without the confirmation', () => {
    expect(checkTransition(responsible, task, 'done', { subtasks: open })).toEqual(OPEN)
    expect(checkTransition(responsible, task, 'done', { subtasks: open, withSubtasks: true })).toEqual(OPEN)
  })

  it('the author and the owner cannot complete on behalf of the responsible', () => {
    for (const actor of [author, owner]) {
      expect(checkTransition(actor, task, 'done', { subtasks: open })).toEqual(FORBIDDEN)
      expect(checkTransition(actor, task, 'done', { subtasks: open, withSubtasks: true })).toEqual(FORBIDDEN)
    }
  })

  it('an unfinished subtask blocks submission regardless of its document or the confirmation', () => {
    const needy = [sub({ requiresDocument: true, attachmentCount: 0 })]
    expect(checkTransition(responsible, task, 'done', { subtasks: needy, withSubtasks: true })).toEqual(OPEN)
    const filled = [sub({ requiresDocument: true, attachmentCount: 1 })]
    expect(checkTransition(responsible, task, 'done', { subtasks: filled, withSubtasks: true })).toEqual(OPEN)
  })

  it('closed subtasks do not interfere', () => {
    expect(checkTransition(responsible, task, 'done', { subtasks: closed })).toEqual(OK)
    expect(checkTransition(responsible, task, 'done', { subtasks: [...closed, sub({ id: 's4', status: 'done', requiresDocument: true })] })).toEqual(OK)
  })

  it('forbidden and document_required come first', () => {
    expect(checkTransition(coexecutor, task, 'done', { subtasks: open })).toEqual(FORBIDDEN)
    expect(checkTransition(stranger, task, 'done', { subtasks: open, withSubtasks: true })).toEqual(FORBIDDEN)
    const needy = makeTask({ status: 'in_progress', requiresDocument: true, attachmentCount: 0 })
    expect(checkTransition(responsible, needy, 'done', { subtasks: open, withSubtasks: true })).toEqual(NO_DOCUMENT)
  })

  it('cancelling does not ask about subtasks', () => {
    expect(checkTransition(author, task, 'done', { cancelled: true, comment: 'Не нужна', subtasks: open })).toEqual(OK)
  })

  it('without the subtasks option nothing changes', () => {
    expect(checkTransition(responsible, task, 'done')).toEqual(OK)
  })

  it('helpers', () => {
    expect(openSubtasks([...open, ...closed]).map((s) => s.id)).toEqual(['s1', 's2'])
    expect(subtasksWithoutDocument([sub({ requiresDocument: true }), sub({ id: 's5', requiresDocument: true, attachmentCount: 2 }), sub({ id: 's6', status: 'done', requiresDocument: true })]).map((s) => s.id)).toEqual(['s1'])
    expect(canCloseWithSubtasks(author, task)).toBe(true)
    expect(canCloseWithSubtasks(owner, task)).toBe(true)
    expect(canCloseWithSubtasks(responsible, task)).toBe(false)
    expect(canCloseWithSubtasks(coexecutor, task)).toBe(false)
  })
})

describe('checkDecline', () => {
  const task = makeTask({ status: 'new' })

  it.each<[ActorName, PolicyResult]>([
    ['owner', FORBIDDEN],
    ['author', FORBIDDEN],
    ['responsible', OK],
    ['coexecutor', FORBIDDEN],
    ['stranger', FORBIDDEN],
  ])('%s with a reason', (name, expected) => {
    expect(checkDecline(ACTORS[name], task, 'Не успею к сроку')).toEqual(expected)
  })

  it.each([undefined, '', '  '])('reason %j is required', (empty) => {
    expect(checkDecline(responsible, task, empty)).toEqual(NO_COMMENT)
  })

  it('only while waiting for acceptance, and only once', () => {
    expect(checkDecline(responsible, makeTask({ status: 'in_progress' }), 'x')).toEqual(INVALID)
    expect(checkDecline(responsible, makeTask({ ...DECLINED }), 'x')).toEqual(INVALID)
  })

  it('not a self-assigned task', () => {
    expect(checkDecline(author, makeTask({ responsibleId: author.id }), 'x')).toEqual(FORBIDDEN)
  })

  it('a hot task can be declined too', () => {
    expect(checkDecline(responsible, makeTask({ priority: 'hot' }), 'x')).toEqual(OK)
  })
})

describe('allowedActions', () => {
  const none: AllowedActions = {
    start: false,
    decline: false,
    complete: false,
    acceptResult: false,
    returnResult: false,
    cancel: false,
    reopen: false,
    remove: false,
    edit: false,
    changeDue: false,
    requestDueChange: false,
    decideDueRequest: false,
    setHot: false,
    setPriority: false,
    manageCoexecutors: false,
    addSubtask: false,
    comment: false,
    ping: false,
  }
  const actions = (keys: (keyof AllowedActions)[]): AllowedActions =>
    keys.reduce((acc, key) => ({ ...acc, [key]: true }), none)

  describe('waiting for acceptance, medium priority', () => {
    const task = makeTask({ status: 'new' })
    it.each<[ActorName, AllowedActions]>([
      ['owner', actions(['cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'ping', 'remove'])],
      ['author', actions(['cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'ping', 'remove'])],
      ['responsible', actions(['start', 'decline', 'complete', 'requestDueChange', 'manageCoexecutors', 'addSubtask', 'comment'])],
      ['coexecutor', actions(['comment'])],
      ['stranger', none],
    ])('%s', (name, expected) => {
      expect(allowedActions(ACTORS[name], task, FLAT)).toEqual(expected)
    })
  })

  describe('declined: the author decides, the responsible only talks', () => {
    const task = makeTask({ status: 'new', ...DECLINED })
    it.each<[ActorName, AllowedActions]>([
      ['author', actions(['cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'remove'])],
      ['responsible', actions(['comment'])],
    ])('%s', (name, expected) => {
      expect(allowedActions(ACTORS[name], task, FLAT)).toEqual(expected)
    })
  })

  describe('in progress', () => {
    const task = makeTask({ status: 'in_progress' })
    it.each<[ActorName, AllowedActions]>([
      ['owner', actions(['cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'ping', 'remove'])],
      ['author', actions(['cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'ping', 'remove'])],
      ['responsible', actions(['complete', 'requestDueChange', 'manageCoexecutors', 'addSubtask', 'comment'])],
      ['coexecutor', actions(['comment'])],
      ['stranger', none],
    ])('%s', (name, expected) => {
      expect(allowedActions(ACTORS[name], task, FLAT)).toEqual(expected)
    })
  })

  describe('done: chat is read-only, author may reopen or permanently remove', () => {
    const task = makeTask({ status: 'done' })
    it.each<[ActorName, AllowedActions]>([
      ['owner', actions(['reopen', 'remove'])],
      ['author', actions(['reopen', 'remove'])],
      ['responsible', none],
      ['coexecutor', none],
      ['stranger', none],
    ])('%s', (name, expected) => {
      expect(allowedActions(ACTORS[name], task, FLAT)).toEqual(expected)
    })
  })

  it('allows the author and the responsible’s manager to remove even cancelled and overdue tasks', () => {
    const others: Actor[] = [responsible, coexecutor, { ...stranger, isAdmin: true }, { ...stranger, rights: ['edit_tasks'] }]
    for (const task of [makeTask(), makeTask({ dueDate: '2020-01-01' }), makeTask({ status: 'done', cancelled: true })]) {
      expect(allowedActions(author, task, FLAT).remove).toBe(true)
      expect(allowedActions(owner, task, FLAT).remove).toBe(true)
      for (const actor of others) expect(allowedActions(actor, task, FLAT).remove).toBe(false)
    }
  })

  describe('hot task: due date and flag belong to the author and the owner', () => {
    const task = makeTask({ status: 'in_progress', priority: 'hot' })

    it.each<[ActorName, boolean, boolean]>([
      ['owner', true, true],
      ['author', true, true],
      ['responsible', false, false],
      ['coexecutor', false, false],
      ['stranger', false, false],
    ])('%s: changeDue -> %s, setPriority / setHot -> %s', (name, due, flag) => {
      const result = allowedActions(ACTORS[name], task, FLAT)
      expect(result.changeDue).toBe(due)
      expect(result.setPriority).toBe(flag)
      expect(result.setHot).toBe(flag)
    })

    it('the responsible cannot request a due change on a hot task', () => {
      expect(allowedActions(responsible, task, FLAT).requestDueChange).toBe(false)
    })

    it('the author can still edit other fields and decide requests', () => {
      const result = allowedActions(author, task, FLAT)
      expect(result.edit).toBe(true)
      expect(result.decideDueRequest).toBe(true)
    })
  })

  describe('ping: those waiting for the result', () => {
    const admin: Actor = { id: 'stranger', role: 'member', isAdmin: true }

    it('author and owner, not the responsible, a coexecutor or a stranger', () => {
      const task = makeTask({ status: 'in_progress' })
      expect(NAMES.filter((name) => allowedActions(ACTORS[name], task, FLAT).ping)).toEqual(['owner', 'author'])
    })

    it('an admin too', () => {
      expect(allowedActions(admin, makeTask({ status: 'new' }), FLAT).ping).toBe(true)
    })

    it('not on a done or declined task', () => {
      expect(allowedActions(author, makeTask({ status: 'done' }), FLAT).ping).toBe(false)
      expect(allowedActions(author, makeTask({ status: 'new', ...DECLINED }), FLAT).ping).toBe(false)
    })

    it('nobody pings themselves', () => {
      const task = makeTask({ authorId: responsible.id })
      expect(allowedActions(responsible, task, FLAT).ping).toBe(false)
    })
  })

  describe('requestDueChange', () => {
    it('only the responsible', () => {
      const task = makeTask({ status: 'in_progress' })
      expect(NAMES.filter((name) => allowedActions(ACTORS[name], task, FLAT).requestDueChange)).toEqual(['responsible'])
    })

    it('not when the responsible is also the author', () => {
      const task = makeTask({ authorId: responsible.id })
      expect(allowedActions(responsible, task, FLAT).requestDueChange).toBe(false)
      expect(allowedActions(responsible, task, FLAT).changeDue).toBe(true)
    })

    it('not on a done task', () => {
      expect(allowedActions(responsible, makeTask({ status: 'done' }), FLAT).requestDueChange).toBe(false)
    })

    it.each(['low', 'medium', 'high'] as const)('allowed with priority %s', (priority) => {
      expect(allowedActions(responsible, makeTask({ priority }), FLAT).requestDueChange).toBe(true)
    })
  })

  describe('addSubtask', () => {
    it('never on a subtask', () => {
      const subtask = makeTask({ parentId: 'p' })
      for (const name of NAMES) expect(allowedActions(ACTORS[name], subtask, FLAT).addSubtask).toBe(false)
    })
  })

  describe('comment through visibility context', () => {
    const parent = makeTask({ id: 'p', authorId: 'boss', responsibleId: stranger.id, coexecutorIds: [] })
    const subtask = makeTask({ id: 's', parentId: 'p', authorId: 'boss', responsibleId: 'worker', coexecutorIds: [] })

    it('a parent participant can comment in the subtask but do nothing else', () => {
      expect(allowedActions(stranger, subtask, { ...FLAT, parent })).toEqual(actions(['comment']))
    })

    it('a subtask assignee can comment in the parent', () => {
      const top = makeTask({ authorId: 'boss', responsibleId: 'lead', coexecutorIds: [] })
      expect(allowedActions(stranger, top, { ...FLAT, subtaskParticipantIds: [stranger.id] })).toEqual(actions(['comment']))
    })

    it('a manager can manage a task when every responsible reports to them, including indirectly', () => {
      const task = makeTask({ authorId: 'E1', responsibleId: 'E2', responsibleIds: ['E2', 'L2'], coexecutorIds: [] })
      expect(allowedActions(person('D1'), task, IN_COMPANY)).toEqual(actions([
        'cancel', 'edit', 'changeDue', 'decideDueRequest', 'setHot', 'setPriority', 'manageCoexecutors', 'addSubtask', 'comment', 'ping', 'remove',
      ]))
      const acrossBranches = { ...task, responsibleIds: ['E2', 'E3'] }
      expect(allowedActions(person('D1'), acrossBranches, IN_COMPANY)).toEqual(actions(['comment']))
      expect(allowedActions(person('E1'), acrossBranches, IN_COMPANY).remove).toBe(true)
    })
  })

  it('flags agree with checkTransition and checkDecline', () => {
    const tasks = [
      ...(['new', 'in_progress', 'done'] as const).map((status) => makeTask({ status })),
      makeTask({ ...DECLINED }),
    ]
    for (const task of tasks) {
      for (const name of NAMES) {
        const actor = ACTORS[name]
        const flags = allowedActions(actor, task, FLAT)
        expect(flags.start).toBe(checkTransition(actor, task, 'in_progress').ok && task.status === 'new')
        expect(flags.decline).toBe(checkDecline(actor, task, 'x').ok)
        expect(flags.complete).toBe(checkTransition(actor, task, 'done').ok)
        expect(flags.cancel).toBe(checkTransition(actor, task, 'done', { cancelled: true, comment: 'x' }).ok)
        expect(flags.reopen).toBe(checkTransition(actor, task, 'in_progress', { comment: 'x' }).ok && task.status === 'done')
      }
    }
  })
})

describe('checkHotLimit', () => {
  it('no open hot tasks -> ok', () => {
    expect(checkHotLimit([], 't1')).toEqual({ ok: true })
  })

  it('setting hot on the already hot task again is fine', () => {
    expect(checkHotLimit(['t1'], 't1')).toEqual({ ok: true })
  })

  it('another open hot task conflicts', () => {
    expect(checkHotLimit(['t2'], 't1')).toEqual({ ok: false, code: 'hot_limit', conflictingTaskId: 't2' })
  })

  it('reports the other task, not the same one', () => {
    expect(checkHotLimit(['t1', 't2'], 't1')).toEqual({ ok: false, code: 'hot_limit', conflictingTaskId: 't2' })
  })
})

describe('ownerNotice', () => {
  const expected: Record<TaskEvent, 'immediate' | 'digest' | null> = {
    task_commented: null,
    task_submitted: null,
    task_returned: null,
    observers_changed: null,
    task_reopened: 'immediate',
    task_overdue: 'immediate',
    hot_set: 'immediate',
    task_created: 'digest',
    task_completed: 'digest',
    task_cancelled: 'digest',
    task_declined: 'digest',
    due_changed: 'digest',
    due_change_requested: 'digest',
    task_started: null,
    task_pinged: null,
    due_change_decided: null,
    due_reminder: null,
    task_updated: null,
    coexecutors_changed: null,
    checklist_item_added: null,
    checklist_item_updated: null,
    checklist_item_removed: null,
  }

  it.each(TASK_EVENTS)('%s on a director\'s task', (event) => {
    expect(ownerNotice(event, author, true)).toBe(expected[event])
  })

  it.each(TASK_EVENTS)('%s by the system', (event) => {
    expect(ownerNotice(event, null, true)).toBe(expected[event])
  })

  it.each(TASK_EVENTS)('%s by the owner -> nothing', (event) => {
    expect(ownerNotice(event, owner, true)).toBeNull()
  })

  it.each(TASK_EVENTS)('%s deeper in the company -> nothing', (event) => {
    expect(ownerNotice(event, author, false)).toBeNull()
  })
})
