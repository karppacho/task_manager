import type { Org, Task } from '@task-manager/shared/model'
import { and, eq, inArray } from 'drizzle-orm'
import { offices, taskAdditionalResponsibles, taskAudienceOffices, taskAudienceUnits, units } from '../../db/schema'
import { apiError } from '../../http/errors'
import type { Conn } from './repository'

type TeamFields = Pick<Task, 'responsibleId' | 'responsibleIds' | 'visibility' | 'audienceOfficeIds' | 'audienceUnitIds'>
const invalid = (message: string) => apiError(400, 'validation', { message })
const unique = (ids: readonly string[]) => [...new Set(ids)].sort()

export function taskTeam(
  primary: string,
  input: Omit<TeamFields, 'responsibleId'>,
  authorId: string,
  org: Org,
  { allowMultipleOutsideOpen = false } = {},
) {
  const ids = input.responsibleIds ?? [primary]
  if (!ids.length || ids[0] !== primary || new Set(ids).size !== ids.length) throw invalid('Укажите основной состав ответственных без повторов, основной ответственный должен быть первым')
  const visibility = input.visibility ?? 'legacy'
  const audienceOfficeIds = unique(input.audienceOfficeIds ?? [])
  const audienceUnitIds = unique(input.audienceUnitIds ?? [])
  const hasAudience = audienceOfficeIds.length + audienceUnitIds.length > 0
  if ((visibility === 'open') !== hasAudience) throw invalid('Выберите аудиторию только для открытой задачи')
  if (ids.length > 1 && visibility !== 'open' && !allowMultipleOutsideOpen) throw invalid('Несколько ответственных доступны для открытой задачи')
  if (visibility === 'open' && ids.some(id => !org.isActive(id) || org.managerOf(id) !== authorId)) {
    throw apiError(403, 'forbidden', { message: 'Ответственных открытой задачи выбирает постановщик из своих прямых подчинённых' })
  }
  return { responsibleId: primary, responsibleIds: [primary, ...unique(ids.slice(1))], visibility, audienceOfficeIds, audienceUnitIds }
}

export async function saveTaskTeam(
  conn: Conn,
  taskId: string,
  team: ReturnType<typeof taskTeam>,
  update?: { previousResponsibleIds: string[]; audienceChanged: boolean },
) {
  const { responsibleIds, audienceOfficeIds, audienceUnitIds } = team
  const additional = responsibleIds.slice(1)
  const previous = update?.previousResponsibleIds.slice(1) ?? []
  const removed = previous.filter(id => !additional.includes(id))
  const added = additional.filter(id => !previous.includes(id))
  if (removed.length) {
    await conn.delete(taskAdditionalResponsibles)
      .where(and(eq(taskAdditionalResponsibles.taskId, taskId), inArray(taskAdditionalResponsibles.userId, removed)))
  }
  if (added.length) await conn.insert(taskAdditionalResponsibles).values(added.map(userId => ({ taskId, userId })))
  if (update && !update.audienceChanged) return

  if (audienceOfficeIds.length && (await conn.select({ id: offices.id }).from(offices).where(inArray(offices.id, audienceOfficeIds))).length !== audienceOfficeIds.length) throw invalid('Офис аудитории не найден')
  if (audienceUnitIds.length && (await conn.select({ id: units.id }).from(units).where(inArray(units.id, audienceUnitIds))).length !== audienceUnitIds.length) throw invalid('Отдел аудитории не найден')
  if (update) {
    await conn.delete(taskAudienceUnits).where(eq(taskAudienceUnits.taskId, taskId))
    await conn.delete(taskAudienceOffices).where(eq(taskAudienceOffices.taskId, taskId))
  }
  if (audienceUnitIds.length) await conn.insert(taskAudienceUnits).values(audienceUnitIds.map(unitId => ({ taskId, unitId })))
  if (audienceOfficeIds.length) await conn.insert(taskAudienceOffices).values(audienceOfficeIds.map(officeId => ({ taskId, officeId })))
}
