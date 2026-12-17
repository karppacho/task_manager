import type { Role } from './types'

/** What the company tree needs to know about a person. */
export interface OrgPerson {
  id: string
  role: Role
  managerId: string | null
  disabled: boolean
  isDirectionRoot?: boolean
  unitId?: string | null
  officeId?: string | null
}

/**
 * The company tree, built from each person's manager. The owner is the root.
 * Someone with no manager, a manager who is not in the list, or caught in a loop counts as a direct
 * report of the owner, so a damaged row never hides people or hangs a walk up the tree.
 */
export interface Org {
  readonly ownerId: string | null
  has(id: string): boolean
  isActive(id: string): boolean
  membershipOf(id: string): { unitId: string | null; officeId: string | null } | undefined
  /** Closest marked manager strictly above the viewer. */
  directionRootOf(viewerId: string): string | null
  /** Structural audience, including disabled accounts. Unknown viewers see no one. */
  viewerScopeOf(viewerId: string): ReadonlySet<string>
  /** All reports at every depth, excluding the manager. */
  descendantsOf(id: string): ReadonlySet<string>
  /** Manager after the repairs above; null only for the owner (or for roots when there is no owner). */
  managerOf(id: string): string | null
  /** Distance from the owner: owner 0, directors 1, … Unknown ids count as 1. */
  levelOf(id: string): number
  /** Direct reports, active and disabled. */
  reportsOf(id: string): readonly string[]
  /** `id` and everyone below it. */
  subtreeOf(id: string): ReadonlySet<string>
  /** Strictly below `ancestorId`. */
  isBelow(id: string, ancestorId: string): boolean
  /** Putting `id` under `newManagerId` would make a loop (or put someone under themselves). */
  wouldCycle(id: string, newManagerId: string): boolean
}

export function buildOrg(people: readonly OrgPerson[], options: { preserveVisibleRoots?: boolean } = {}): Org {
  const byId = new Map(people.map((person) => [person.id, person]))
  const ownerId = people.find((person) => person.role === 'owner')?.id ?? null

  const manager = new Map<string, string | null>()
  for (const person of people) {
    if (person.id === ownerId) manager.set(person.id, null)
    else if (options.preserveVisibleRoots && person.managerId === null) manager.set(person.id, null)
    else if (person.managerId && person.managerId !== person.id && byId.has(person.managerId)) manager.set(person.id, person.managerId)
    else manager.set(person.id, ownerId)
  }

  // Break loops: walk up from everyone; a person met twice on one walk is re-hung under the owner.
  const rooted = new Set<string>()
  for (const person of people) {
    const path = new Set<string>()
    let current: string | null = person.id
    while (current !== null && !rooted.has(current)) {
      if (path.has(current)) {
        manager.set(current, ownerId === current ? null : ownerId)
        break
      }
      path.add(current)
      current = manager.get(current) ?? null
    }
    for (const id of path) rooted.add(id)
  }

  const reports = new Map<string, string[]>()
  for (const [id, boss] of manager) {
    if (boss === null) continue
    reports.set(boss, [...(reports.get(boss) ?? []), id])
  }

  const levels = new Map<string, number>()
  const levelOf = (id: string): number => {
    const known = levels.get(id)
    if (known !== undefined) return known
    if (!manager.has(id)) return 1
    // Walk up to a known level or the root, then fill in levels on the way back down.
    const chain: string[] = []
    let current: string | null = id
    let base = 0
    while (current !== null) {
      const cached = levels.get(current)
      if (cached !== undefined) {
        base = cached
        break
      }
      chain.push(current)
      const boss: string | null = manager.get(current) ?? null
      if (boss === null) {
        // The owner is level 0; a root without an owner above counts as level 1.
        base = current === ownerId ? -1 : 0
        break
      }
      current = boss
    }
    for (let i = chain.length - 1, level = base + 1; i >= 0; i--, level++) levels.set(chain[i]!, level)
    return levels.get(id)!
  }

  const subtrees = new Map<string, ReadonlySet<string>>()
  const subtreeOf = (id: string): ReadonlySet<string> => {
    const known = subtrees.get(id)
    if (known) return known
    const found = new Set<string>([id])
    const queue = [id]
    while (queue.length > 0) {
      for (const report of reports.get(queue.shift()!) ?? []) {
        if (found.has(report)) continue
        found.add(report)
        queue.push(report)
      }
    }
    subtrees.set(id, found)
    return found
  }

  const allIds = new Set(byId.keys())
  const empty = new Set<string>()
  const directionRootOf = (viewerId: string): string | null => {
    let boss = manager.get(viewerId) ?? null
    while (boss !== null && !byId.get(boss)?.isDirectionRoot) boss = manager.get(boss) ?? null
    return boss
  }

  return {
    ownerId,
    directionRootOf,
    viewerScopeOf(viewerId) {
      if (!byId.has(viewerId)) return empty
      const root = directionRootOf(viewerId)
      return root === null ? allIds : subtreeOf(root)
    },
    descendantsOf(id) {
      const descendants = new Set(subtreeOf(id))
      descendants.delete(id)
      return descendants
    },
    membershipOf(id) {
      const person = byId.get(id)
      return person ? { unitId: person.unitId ?? null, officeId: person.officeId ?? null } : undefined
    },
    has: (id) => byId.has(id),
    isActive: (id) => byId.has(id) && !byId.get(id)!.disabled,
    managerOf: (id) => manager.get(id) ?? null,
    levelOf,
    reportsOf: (id) => reports.get(id) ?? [],
    subtreeOf,
    isBelow: (id, ancestorId) => id !== ancestorId && subtreeOf(ancestorId).has(id),
    wouldCycle: (id, newManagerId) => newManagerId === id || subtreeOf(id).has(newManagerId),
  }
}

/** A direct report of the owner — the owner hears about tasks they set or carry. */
export function isDirector(org: Org, id: string): boolean {
  return org.ownerId !== null && id !== org.ownerId && org.managerOf(id) === org.ownerId
}
