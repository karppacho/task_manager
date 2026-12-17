import { buildOrg, type OrgPerson } from './org'
import type { Actor, Task } from './types'

// Test fixtures; not exported from the model entry point.

export const owner: Actor = { id: 'owner', role: 'owner', isAdmin: true }
export const author: Actor = { id: 'author', role: 'member', isAdmin: false }
export const responsible: Actor = { id: 'resp', role: 'member', isAdmin: false }
export const coexecutor: Actor = { id: 'coex', role: 'member', isAdmin: false }
export const stranger: Actor = { id: 'stranger', role: 'member', isAdmin: false }

export const ACTORS = { owner, author, responsible, coexecutor, stranger }
export type ActorName = keyof typeof ACTORS

/** Everyone directly under the owner: visibility reduces to «participants only», as before the tree. */
export const FLAT_ORG = buildOrg(
  Object.values(ACTORS).map((actor) => ({
    id: actor.id,
    role: actor.role,
    managerId: actor.role === 'owner' ? null : owner.id,
    disabled: false,
  })),
)

/**
 * The test company of the access matrix:
 *
 *   O (owner)
 *   ├ D1 ─ M1 ─ E1, E2, X (disabled)
 *   │    └ L2 (assistant, no reports)
 *   ├ D2 ─ M2 ─ E3, ADM (administrator)
 *   └ Z  (no manager in the data: counts as under O)
 */
export const COMPANY: OrgPerson[] = [
  { id: 'O', role: 'owner', managerId: null, disabled: false },
  { id: 'D1', role: 'member', managerId: 'O', disabled: false },
  { id: 'D2', role: 'member', managerId: 'O', disabled: false },
  { id: 'Z', role: 'member', managerId: null, disabled: false },
  { id: 'M1', role: 'member', managerId: 'D1', disabled: false },
  { id: 'L2', role: 'member', managerId: 'D1', disabled: false },
  { id: 'E1', role: 'member', managerId: 'M1', disabled: false },
  { id: 'E2', role: 'member', managerId: 'M1', disabled: false },
  { id: 'X', role: 'member', managerId: 'M1', disabled: true },
  { id: 'M2', role: 'member', managerId: 'D2', disabled: false },
  { id: 'E3', role: 'member', managerId: 'M2', disabled: false },
  { id: 'ADM', role: 'member', managerId: 'M2', disabled: false },
]
export const COMPANY_ORG = buildOrg(COMPANY)

/** An actor of the test company by id. */
export function person(id: string): Actor {
  return { id, role: id === 'O' ? 'owner' : 'member', isAdmin: id === 'ADM' }
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 't1',
    parentId: null,
    title: 'Подготовить отчёт',
    description: '',
    authorId: author.id,
    responsibleId: responsible.id,
    divisionScope: 'unspecified',
    divisionId: null,
    coexecutorIds: [coexecutor.id],
    observerIds: [],
    status: 'new',
    priority: 'medium',
    dueDate: '2026-11-10',
    dueTime: null,
    startDate: null,
    requiresDocument: false,
    requireResultComment: false,
    resultComment: null,
    lastSubmittedAt: null,
    cancelled: false,
    createdAt: '2026-10-20T09:00:00.000Z',
    updatedAt: '2026-10-20T09:00:00.000Z',
    completedAt: null,
    seenAt: null,
    startedAt: null,
    declinedAt: null,
    declineComment: null,
    attachmentCount: 0,
    checklist: { done: 0, total: 0 },
    subtasks: { done: 0, total: 0 },
    commentCount: 0,
    ...overrides,
  }
}
