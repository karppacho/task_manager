import { z } from 'zod'
import type { Directory, Kit } from '../common'
import { apiError } from '../../http/errors'

export const teamFields = {
  visibility: z.enum(['private', 'open']).optional().describe('Видимость новой задачи, если её указал пользователь'),
  responsibles: z.array(z.string().trim().min(1)).min(1).optional().describe('Все ответственные одной задачи без повторов, первым — сотрудник из responsible. Это не соисполнители. Для открытой задачи — только прямые подчинённые постановщика.'),
  audience_units: z.array(z.string().trim().min(1)).optional().describe('Названия отделов, которым открыта задача'),
  audience_offices: z.array(z.string().trim().min(1)).optional().describe('Названия отдельных офисов, которым открыта задача'),
  audience_office_groups: z.array(z.string().trim().min(1)).optional().describe('Все офисы выбранных подразделений, например Служба поддержки'),
}
type Named = { id: string; name: string }
type TeamInput = { visibility?: 'private' | 'open'; audience_units?: string[]; audience_offices?: string[]; audience_office_groups?: string[]; responsibles?: string[] }

/** Resolve every new assignment with the same names, self aliases, permissions and ambiguity hints. */
export function resolveNewTeam(dir: Directory, resolve: Kit['resolve'], pool: Directory['active'], input: TeamInput & { responsible: string }, prefix = '') {
  const { responsible, responsibles, ...audience } = input
  const reason = 'нельзя назначить: задачи ставят себе или сотрудникам своего уровня и ниже'
  const primary = resolve(dir, responsible, pool, reason, prefix + 'responsible')
  if ('error' in primary) return primary
  const ids: string[] = []
  for (const [index, name] of (responsibles ?? []).entries()) {
    const member = resolve(dir, name, pool, reason, `${prefix}responsibles[${index}]`)
    if ('error' in member) return member
    ids.push(member.user.id)
  }
  return {
    ...teamInput(dir, audience),
    responsibleId: primary.user.id,
    responsibleIds: responsibles ? ids : undefined,
  }
}

export function teamInput(dir: Directory, input: TeamInput) {
  const find = <T extends Named>(value: string, rows: readonly T[]) => {
    const term = value.trim().toLocaleLowerCase('ru')
    const matches = rows.filter(row => row.id === term || row.name.toLocaleLowerCase('ru') === term)
    if (matches.length !== 1) throw apiError(400, 'validation', { message: `Уточните название: ${value}` })
    return matches[0]!
  }
  const offices = input.audience_offices?.map(name => find(name, dir.offices ?? []).id)
  const groups = input.audience_office_groups?.flatMap(name => find(name, (dir.divisions ?? []).filter(d => !d.archivedAt)).officeIds)
  return {
    visibility: input.visibility,
    responsibleIds: input.responsibles?.map(name => find(name, dir.active.map(person => ({ id: person.id, name: `${person.firstName} ${person.lastName}` }))).id),
    audienceUnitIds: input.audience_units?.map(name => find(name, dir.units ?? []).id),
    audienceOfficeIds: offices || groups ? [...new Set([...(offices ?? []), ...(groups ?? [])])] : undefined,
  }
}
