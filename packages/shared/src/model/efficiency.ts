/** A null percent means no qualifying accepted result; no record means the viewer cannot see it. */
export interface EmployeeEfficiency {
  userId: string
  percent: number | null
  accepted: number
  firstOnTime: number
  reworkedOnTime: number
  late: number
  overdue: number
}

export interface EmployeeEfficiencyDto {
  /** Inclusive Moscow calendar dates. */
  from: string
  to: string
  people: EmployeeEfficiency[]
}

export const EFFICIENCY_DAYS = 30
export const EFFICIENCY_MIN_SAMPLE = 5

export function efficiencyBand(percent: number | null): 'empty' | 'red' | 'yellow' | 'green' {
  if (percent === null) return 'empty'
  if (percent < 65) return 'red'
  return percent < 85 ? 'yellow' : 'green'
}
