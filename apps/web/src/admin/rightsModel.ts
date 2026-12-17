import {
  ADMIN_RIGHTS,
  ADMIN_RIGHT_KEYS,
  checkRightsChange,
  checkUnitRightsChange,
  sameTaskVisibilityScope,
  type AdminRight,
  type AdminRightInfo,
  type PersonRightsDto,
  type RightsChangeRefusal,
  type RightsChangeTarget,
  type RightsHolder,
  type Role,
  type SetPersonRightsInput,
  type TaskVisibilityScope,
  type TaskVisibilitySetting,
  type UnitRightsInput,
} from '@task-manager/shared/model'

// The employee card and department settings use the same rights rules as the server.

// ---------- a person: «да», «нет» or «как у отдела» ----------

export type RightChoice = 'yes' | 'no' | 'unit'

/** Who looks at whose rights: the viewer holds what `rights` lists (their own UserDto from the session). */
type Viewer = RightsHolder & { id: string }

interface RightRowBase {
  info: AdminRightInfo
  /** What the person's department grants: the value behind «как у отдела». */
  fromUnit: boolean
  /** Why this viewer may not change the row (a shared refusal); null = may. */
  locked: RightsChangeRefusal | null
}

type OrdinaryRight = Exclude<AdminRight, 'see_all_tasks'>

export type RightRow = RightRowBase & (
  | { key: OrdinaryRight; saved: RightChoice }
  | { key: 'see_all_tasks'; saved: TaskVisibilitySetting }
)

export interface TaskVisibilityDraft {
  mode: TaskVisibilitySetting['mode']
  /** Retain the checkbox choices while the user tries another mode before saving. */
  scope: TaskVisibilityScope
}

/** One position per right; the draft of the form is the same shape. */
export type RightsDraft = Record<OrdinaryRight, RightChoice> & { see_all_tasks: TaskVisibilityDraft }

export function choiceOf(personal: PersonRightsDto['personal'], right: AdminRight): RightChoice {
  const value = personal[right]
  return value === true ? 'yes' : value === false ? 'no' : 'unit'
}

/** The person as the rules about handing out rights see them: the rights they hold now. */
export function rightsTarget(dto: PersonRightsDto, person: { id: string; role: Role }): RightsChangeTarget {
  return {
    id: person.id,
    role: person.role,
    isAdmin: dto.isAdmin,
    rights: dto.effective,
    ...(dto.taskVisibility?.mode === 'selected' ? { taskVisibilityScope: dto.taskVisibility.scope } : {}),
  }
}

function taskVisibilityOf(dto: PersonRightsDto): TaskVisibilitySetting {
  const full = dto.personal.see_all_tasks
  return dto.taskVisibility ?? { mode: full === true ? 'all' : full === false ? 'default' : 'inherit' }
}

/** The eleven rights of the person in the order of the PM's numbering, each with its position and whether the viewer may change it. */
export function rightRows(dto: PersonRightsDto, viewer: Viewer, person: { id: string; role: Role }, isReport = false): RightRow[] {
  const target = rightsTarget(dto, person)
  return ADMIN_RIGHTS.map((info) => {
    const { key } = info
    const row = { info, fromUnit: dto.fromUnit.includes(key), locked: checkRightsChange(viewer, target, { rights: [key] }, isReport) }
    return key === 'see_all_tasks'
      ? { ...row, key, saved: taskVisibilityOf(dto) }
      : { ...row, key, saved: choiceOf(dto.personal, key) }
  })
}

/**
 * Why the viewer may change none of this person's rights (their own, the owner's, someone who holds more); null when some can be.
 * A single right the viewer lacks is not here: that greys one row (RightRow.locked = 'not_held').
 */
export function wholeLock(dto: PersonRightsDto, viewer: Viewer, person: { id: string; role: Role }, isReport = false): RightsChangeRefusal | null {
  return checkRightsChange(viewer, rightsTarget(dto, person), {}, isReport)
}

export function draftFrom(rows: readonly RightRow[]): RightsDraft {
  return Object.fromEntries(rows.map((row) => [
    row.key,
    row.key === 'see_all_tasks' && row.saved.mode !== 'selected'
      ? { ...row.saved, scope: { unitIds: [], officeIds: [] } }
      : row.saved,
  ])) as RightsDraft
}

const VALUE: Record<RightChoice, boolean | null> = { yes: true, no: false, unit: null }

/** Send only changed settings the viewer can edit. */
export function rightsInput(rows: readonly RightRow[], draft: RightsDraft): SetPersonRightsInput {
  const input: SetPersonRightsInput = { rights: {} }
  for (const row of rows) {
    if (row.locked) continue
    if (row.key === 'see_all_tasks') {
      const { mode, scope } = draft.see_all_tasks
      if (mode !== row.saved.mode || (mode === 'selected' && row.saved.mode === 'selected' && !sameTaskVisibilityScope(scope, row.saved.scope))) {
        input.taskVisibility = mode === 'selected' ? { mode, scope } : { mode }
      }
    } else if (draft[row.key] !== row.saved) {
      input.rights[row.key] = VALUE[draft[row.key]]
    }
  }
  return input
}

export function hasRightsChanges(rows: readonly RightRow[], draft: RightsDraft): boolean {
  const input = rightsInput(rows, draft)
  return input.taskVisibility !== undefined || Object.keys(input.rights).length > 0
}

/** «Как у отдела (сейчас: да)»: the third position says what following the department means for this person. */
export function unitChoiceLabel(row: Pick<RightRow, 'fromUnit'>): string {
  return `Как у отдела (сейчас: ${row.fromUnit ? 'да' : 'нет'})`
}

/** How many personal settings the person has (true or false): what turning «Администратор» on clears. */
export function personalCount(personal: PersonRightsDto['personal']): number {
  return ADMIN_RIGHT_KEYS.filter((right) => personal[right] !== undefined).length
}

// ---------- a department: eleven checkboxes ----------

export interface UnitRightRow {
  info: AdminRightInfo
  checked: boolean
  /** Why this viewer may not change the row: the department's rights are handed out only from one's own. */
  locked: RightsChangeRefusal | null
}

/** The rows of the department's form for the draft set; a right the viewer lacks can be neither given nor taken. */
export function unitRightRows(viewer: RightsHolder, draft: ReadonlySet<AdminRight>): UnitRightRow[] {
  return ADMIN_RIGHTS.map((info) => ({ info, checked: draft.has(info.key), locked: checkUnitRightsChange(viewer, [info.key]) }))
}

/** The rights whose state differs between what the department has and the draft (given or taken away). */
export function unitRightsDiff(granted: readonly AdminRight[], draft: ReadonlySet<AdminRight>): AdminRight[] {
  const had = new Set(granted)
  return ADMIN_RIGHT_KEYS.filter((right) => had.has(right) !== draft.has(right))
}

/** The department's rights as a whole (the old set is replaced), in the PM's order. */
export function unitRightsInput(draft: ReadonlySet<AdminRight>): UnitRightsInput {
  return { rights: ADMIN_RIGHT_KEYS.filter((right) => draft.has(right)) }
}

/**
 * The names of the rights, in the PM’s order: «Приглашать сотрудников; Видеть все задачи»; empty for none. Numbers are not shown
 * (decision 30.10); a semicolon, since a name may hold commas («Менять руководителя, отдел и офис»).
 */
export function grantedLabels(rights: readonly AdminRight[] | undefined): string {
  return ADMIN_RIGHTS.filter((info) => rights?.includes(info.key))
    .map((info) => info.label)
    .join('; ')
}

/** What the department’s row says about the rights it grants. */
export function grantedText(rights: readonly AdminRight[] | undefined): string {
  const labels = grantedLabels(rights)
  return labels ? `Права: ${labels}` : 'Права не выдаёт'
}
