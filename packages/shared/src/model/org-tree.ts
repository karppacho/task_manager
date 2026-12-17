import { buildOrg, type Org, type OrgPerson } from './org'
import { hasRight, type AdminRight, type RightsHolder } from './rights'

// Pure helpers for «Структура», «Сотрудники» and the employee card: tree rows, search, counts, and who
// may be picked as a manager. The web app has no test runner, so the logic lives here (org-tree.test.ts).

/** What the people screens need to know about a person; a UserDto fits. */
export interface TreePerson extends OrgPerson {
  firstName: string
  lastName: string
  jobTitle: string
}

export function personName(person: Pick<TreePerson, 'firstName' | 'lastName'>): string {
  return `${person.firstName} ${person.lastName}`.trim()
}

/** Active people first, then by name. */
export function comparePeople(a: TreePerson, b: TreePerson): number {
  return Number(a.disabled) - Number(b.disabled) || personName(a).localeCompare(personName(b), 'ru')
}

// ---------- structure tree ----------

export interface TreeRow {
  id: string
  /** 0 for the top of the tree. */
  depth: number
  /** Direct reports shown under this person (hidden disabled people are not counted). */
  reportCount: number
  expanded: boolean
}

export interface TreeOptions {
  /** Ids whose branch is folded; everything else is open. */
  collapsed?: ReadonlySet<string>
  /** Disabled people are left out unless this is set. */
  showDisabled?: boolean
}

/**
 * The company as a flat list of rows in reading order (depth first, active people before disabled,
 * then by name), starting from the owner. A hidden disabled person does not hide the active people
 * below them: those move up to their nearest shown manager. Without an owner, everyone with no
 * manager starts a tree.
 */
export function buildTreeRows(people: readonly TreePerson[], options: TreeOptions = {}): TreeRow[] {
  const { collapsed = new Set<string>(), showDisabled = false } = options
  const org = buildOrg(people)
  const byId = new Map(people.map((person) => [person.id, person]))
  const shown = (id: string) => showDisabled || org.isActive(id)

  const shownReports = (id: string): string[] => {
    const result: string[] = []
    for (const reportId of org.reportsOf(id)) {
      if (shown(reportId)) result.push(reportId)
      else result.push(...shownReports(reportId))
    }
    return result.sort((a, b) => comparePeople(byId.get(a)!, byId.get(b)!))
  }

  const rows: TreeRow[] = []
  const visit = (id: string, depth: number): void => {
    const reports = shownReports(id)
    const expanded = reports.length > 0 && !collapsed.has(id)
    rows.push({ id, depth, reportCount: reports.length, expanded })
    if (expanded) for (const reportId of reports) visit(reportId, depth + 1)
  }

  const roots = people
    .filter((person) => org.managerOf(person.id) === null)
    .sort((a, b) => Number(b.id === org.ownerId) - Number(a.id === org.ownerId) || comparePeople(a, b))
  for (const root of roots) {
    // A hidden root (only a disabled owner, say) still shows the people below it.
    if (shown(root.id)) visit(root.id, 0)
    else for (const id of shownReports(root.id)) visit(id, 0)
  }
  return rows
}

/** People who have someone under them in the tree built by buildTreeRows: the nodes that can fold. */
export function branchIds(people: readonly TreePerson[], showDisabled = false): string[] {
  return buildTreeRows(people, { showDisabled }).filter((row) => row.reportCount > 0).map((row) => row.id)
}

// ---------- search and counts ----------

const normalize = (text: string) => text.toLowerCase().replaceAll('ё', 'е')

/**
 * The «Сотрудники» list: every word of the query must be found in the name or the job title
 * (case and ё/е do not matter). An empty query returns everyone. Active people first, then by name.
 */
export function searchPeople<T extends TreePerson>(people: readonly T[], query: string): T[] {
  const words = normalize(query).split(/\s+/).filter(Boolean)
  const matches = people.filter((person) => {
    if (words.length === 0) return true
    const haystack = normalize(`${personName(person)} ${person.jobTitle}`)
    return words.every((word) => haystack.includes(word))
  })
  return matches.sort(comparePeople)
}

/**
 * «Структура» with a query (decision 30.10, evening): the people searchPeople finds, each with the whole chain of their managers up
 * to the owner, so that the tree keeps its shape around them. A disabled match counts only when disabled people are shown. `people`
 * carry the managers as the whole tree has them (after its repairs), so the shorter list hangs the same way; `found` are the
 * matches themselves, to mark them.
 */
export function searchTree(people: readonly TreePerson[], query: string, showDisabled = false): { people: TreePerson[]; found: ReadonlySet<string> } {
  const org = buildOrg(people)
  const found = new Set(searchPeople(people, query).filter((person) => showDisabled || !person.disabled).map((person) => person.id))
  const kept = new Set<string>()
  for (const id of found) {
    // managerOf has no loops: the walk ends at the owner (or at a root), or at someone already kept.
    for (let current: string | null = id; current !== null && !kept.has(current); current = org.managerOf(current)) kept.add(current)
  }
  return {
    people: people.filter((person) => kept.has(person.id)).map((person) => ({ ...person, managerId: org.managerOf(person.id) })),
    found,
  }
}

export function countPeople(people: readonly TreePerson[]): { active: number; disabled: number } {
  const disabled = people.filter((person) => person.disabled).length
  return { active: people.length - disabled, disabled }
}

// ---------- who may do what on a card ----------

export interface PeopleActor extends RightsHolder {
  id: string
}

/** Someone strictly above the person, or the holder of `right`; on their own card only the owner (nobody is above). */
function editsCard(org: Org, actor: PeopleActor, targetId: string, right: AdminRight): boolean {
  // One's own card, and the owner's card whoever looks: only the owner (nobody is above; the owner is untouchable).
  if (actor.id === targetId || targetId === org.ownerId) return actor.id === org.ownerId
  return hasRight(actor, right) || org.isBelow(targetId, actor.id)
}

/** The person's name, job title, birthday and work schedule: right 3 or someone above (mirrors PATCH /api/users/:id). */
export function canEditProfile(org: Org, actor: PeopleActor, targetId: string): boolean {
  return editsCard(org, actor, targetId, 'edit_profile')
}

/** The person's manager, department and office: right 2 or someone above (mirrors PATCH /api/users/:id). */
export function canEditPlacement(org: Org, actor: PeopleActor, targetId: string): boolean {
  return editsCard(org, actor, targetId, 'set_structure')
}

/** Anything on the card besides contacts: the profile or the placement. */
export function canEditCard(org: Org, actor: PeopleActor, targetId: string): boolean {
  return canEditProfile(org, actor, targetId) || canEditPlacement(org, actor, targetId)
}

/**
 * Whether the actor may put the person under `managerId` (a loop is the caller's check). Someone above the person moves them
 * inside their own branch; right 2 anywhere, except into the actor's own branch from outside it — under the actor or anyone
 * below: that would hand the actor the person's tasks, pulse and card without rights 3, 5 and 7 (security review 30.10).
 * That move is for the owner and administrators. Mirrors PATCH /api/users/:id.
 */
export function canMoveUnder(org: Org, actor: PeopleActor, targetId: string, managerId: string): boolean {
  if (!canEditPlacement(org, actor, targetId)) return false
  const inBranch = (id: string) => id === actor.id || org.isBelow(id, actor.id)
  if (org.isBelow(targetId, actor.id) && inBranch(managerId)) return true
  if (!hasRight(actor, 'set_structure')) return false
  return actor.role === 'owner' || actor.isAdmin || inBranch(targetId) || !inBranch(managerId)
}

/** Whom the viewer may put the person under: active people only, never the person or anyone below them (a loop), by canMoveUnder. */
export function managerCandidates<T extends TreePerson>(people: readonly T[], actor: PeopleActor, targetId: string): T[] {
  const org = buildOrg(people)
  return people
    .filter((person) => person.id !== targetId && org.isActive(person.id) && !org.wouldCycle(targetId, person.id))
    .filter((person) => canMoveUnder(org, actor, targetId, person.id))
    .sort(comparePeople)
}

/** Active people an admin may pick as the manager of a new employee. */
export function inviteManagerCandidates<T extends TreePerson>(people: readonly T[]): T[] {
  return people.filter((person) => !person.disabled).sort(comparePeople)
}

/** The birthday is seen by the person, everyone above them in the tree and right 3. */
export function canSeeBirthDate(org: Org, viewer: PeopleActor, targetId: string): boolean {
  return viewer.id === targetId || hasRight(viewer, 'edit_profile') || org.isBelow(targetId, viewer.id)
}

/**
 * The pulse and workload are seen by the person, everyone above them in the tree (the owner is its root)
 * and right 7 (administrators hold it); colleagues of the same level are not (PM 29.10).
 */
export function canSeePulse(org: Org, viewer: PeopleActor, targetId: string): boolean {
  return viewer.id === targetId || hasRight(viewer, 'see_pulse') || org.isBelow(targetId, viewer.id)
}
