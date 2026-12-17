import { z } from 'zod'
import type { DivisionDto, TaskDivision } from '@task-manager/shared/model'
import { ApiHttpError } from '../../http/errors'
import type { Directory } from '../common'

export const DivisionWriteFields = {
  division_scope: z.enum(['unspecified', 'company', 'division']).optional().describe('Контекст задачи: не указан, общая компании или конкретное подразделение. Только по просьбе пользователя; независим от исполнителя.'),
  division: z.string().trim().min(1).optional().describe('Название подразделения или id из get_context; только вместе с division_scope=division. Не выводить бренд из отдела/исполнителя.'),
}
export function divisionIdOf(input: string, dir: Pick<Directory, 'divisions'>, previousId?: string | null): string {
  const all = (dir.divisions ?? []).filter(item => !item.archivedAt || item.id === previousId)
  const key = input.trim().toLocaleLowerCase('ru')
  const matches = all.filter(item => item.id === key || item.name.toLocaleLowerCase('ru') === key)
  if (matches.length !== 1) throw new ApiHttpError(400, { error: 'validation', message: `Укажите одно действующее подразделение. Доступны: ${all.map(item => item.name).join(', ') || 'пока нет'}.` })
  return matches[0]!.id
}
export function divisionInput(input: { division_scope?: TaskDivision['divisionScope']; division?: string }, dir: Pick<Directory, 'divisions'>, previousId?: string | null): Partial<TaskDivision> {
  if (input.division_scope === undefined && input.division === undefined) return {}
  if (input.division_scope === 'division' && input.division) return { divisionScope: 'division', divisionId: divisionIdOf(input.division, dir, previousId) }
  if (!input.division && (input.division_scope === 'company' || input.division_scope === 'unspecified')) return { divisionScope: input.division_scope, divisionId: null }
  throw new ApiHttpError(400, { error: 'validation', message: 'Для конкретного подразделения передайте division_scope=division и его название; для общей задачи — company без division.' })
}
export const DivisionSummaryOut = z.object({ id: z.string(), name: z.string(), archived: z.boolean() })
export const divisionSummary = (items: DivisionDto[] = []) => items.map(item => ({ id: item.id, name: item.name, archived: Boolean(item.archivedAt) }))
