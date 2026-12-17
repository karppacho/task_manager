/** The single task filter never inherits the responsible employee's memberships or legacy «include company». */
export function taskDivisionParams(value: string | null): Record<string, string | null> {
  const scope = value === 'company' || value === 'unspecified' ? value : null
  return { employeeDivisionId: null, taskDivisionId: scope ? null : value || null, taskDivisionScope: scope, includeCompany: null }
}

export function taskDivisionSelection(value: { taskDivisionId: string | null; taskDivisionScope: string | null }): string | null {
  return value.taskDivisionScope === 'company' || value.taskDivisionScope === 'unspecified' ? value.taskDivisionScope : value.taskDivisionId
}

export function taskOnlyDivisionState(value: {
  employeeDivisionId: string | null
  taskDivisionId: string | null
  taskDivisionScope: 'company' | 'unspecified' | null
  includeCompany: boolean
}) {
  return { ...value, employeeDivisionId: null, includeCompany: false, taskDivisionId: value.taskDivisionScope ? null : value.taskDivisionId }
}
