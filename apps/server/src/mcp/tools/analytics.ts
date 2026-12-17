import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { AnalyticsQuery, canSeePulse } from '@task-manager/shared/model'
import { z } from 'zod'
import { currentActor } from '../../modules/admin/guards'
import { loadPersonPulse, loadPulse, loadPulseForQuery, loadPersonPulseForQuery } from '../../modules/pulse/service'
import { loadRatingForQuery } from '../../modules/rating/service'
import { defineTool, fail, isSelf, matchPerson, ok, READ_ONLY, type Kit } from '../common'
import { orgOf } from './read-directory'

const count = z.number().int().nonnegative()
const minutes = z.number().nonnegative().nullable()
const bounds = { period: AnalyticsQuery.shape.period, from: z.iso.date(), to: z.iso.date() }
const RatingOut = z.strictObject({
  ...bounds,
  period: AnalyticsQuery.shape.period,
  rows: z.array(z.strictObject({ userId: z.string(), place: count, points: z.number(), done: count, doneOnTime: count })),
  noTasks: z.array(z.string()),
})
const FiguresOut = z.strictObject({
  userId: z.string(),
  now: z.strictObject({ inWork: count, waiting: count, overdue: count, review: count.optional() }),
  period: z.strictObject({
    done: count, doneOnTime: count, avgCompletionMinutes: minutes, avgReactionMinutes: minutes,
    reactions: count, reopened: count, dueMoved: count,
  }),
  load: z.strictObject({ score: count, level: z.enum(['free', 'busy', 'overloaded']), open: count }),
  weeks: z.array(z.strictObject({ from: z.iso.date(), done: count, doneOnTime: count, avgReactionMinutes: minutes })),
  last30: z.strictObject({ done: count, doneOnTime: count }),
})
const notFound = () => fail('Пульс сотрудника не найден или недоступен.', { code: 'not_found', category: 'not_found', field: 'person' })

/** Read adapters only: the API services own all calculations and visibility decisions. */
export function registerAnalyticsTools(server: McpServer, kit: Kit): void {
  const { ctx } = kit
  defineTool(server, kit, 'get_rating', {
    title: 'Рейтинг сотрудников',
    description: 'Рейтинг сотрудников по тем же правилам, что в приложении: места, баллы, завершённые задачи и сотрудники без задач. ' +
      'Доступен каждому вошедшему пользователю. period: week (по умолчанию) или month с at, range с обязательными from/to, all за всю историю. at: дата внутри периода YYYY-MM-DD, по умолчанию сегодня по Москве. Только чтение.',
    input: AnalyticsQuery.shape,
    strictInput: true,
    output: RatingOut.shape,
    annotations: READ_ONLY,
  }, async (input) => {
    const query = AnalyticsQuery.parse(input)
    const actor = await currentActor(ctx.db, ctx.actor)
    const result = await loadRatingForQuery(ctx.db, query, ctx.now(), actor.id)
    return ok(`Рейтинг за ${result.from}–${result.to}${result.rows.length ? '' : ': за период нет оценённых задач'}.\n${JSON.stringify(result)}`, { ...result })
  })

  defineTool(server, kit, 'get_pulse', {
    title: 'Пульс команды',
    description: 'Пульс и нагрузка только доступных пользователю сотрудников: текущие задачи, результаты периода, динамика недель и последние 30 дней. ' +
      'Доступ совпадает с приложением. period: week (по умолчанию) или month с at, range с обязательными from/to, all за всю историю. at: YYYY-MM-DD, по умолчанию сегодня по Москве. Только чтение.',
    input: AnalyticsQuery.shape,
    strictInput: true,
    output: { ...bounds, people: z.array(FiguresOut) },
    annotations: READ_ONLY,
  }, async (input) => {
    const query = AnalyticsQuery.parse(input)
    const { period, at } = query
    const actor = await currentActor(ctx.db, ctx.actor)
    const result = period === 'week' || period === 'month' ? await loadPulse(ctx.db, actor, period, at, ctx.now()) : await loadPulseForQuery(ctx.db, actor, query, ctx.now())
    return ok(`Пульс за ${result.from}–${result.to}: сотрудников ${result.people.length}.\n${JSON.stringify(result)}`, { ...result })
  })

  defineTool(server, kit, 'get_person_pulse', {
    title: 'Пульс сотрудника',
    description: 'Пульс и нагрузка одного доступного сотрудника по тем же правилам, что в приложении. person: имя, фамилия, «я» либо id из списка сотрудников; ' +
      'при совпадении имён спроси пользователя, кого выбрать. period: week (по умолчанию) или month с at, range с обязательными from/to, all за всю историю. at: YYYY-MM-DD, по умолчанию сегодня по Москве. Только чтение.',
    input: { ...AnalyticsQuery.shape, person: z.string().trim().min(1).max(200) },
    strictInput: true,
    output: { ...bounds, person: FiguresOut },
    annotations: READ_ONLY,
  }, async ({ person, ...input }) => {
    const query = AnalyticsQuery.parse(input)
    const { period, at } = query
    const readPerson = (userId: string, actor: Parameters<typeof loadPersonPulse>[1]) => period === 'week' || period === 'month'
      ? loadPersonPulse(ctx.db, actor, userId, period, at, ctx.now()) : loadPersonPulseForQuery(ctx.db, actor, userId, query, ctx.now())
    const actor = await currentActor(ctx.db, ctx.actor)
    // Explicit IDs have exactly the API's semantics, including its treatment of disabled employees.
    if (z.uuid().safeParse(person).success) {
      const result = await readPerson(person, actor)
      return result ? ok(`Пульс за ${result.from}–${result.to}.\n${JSON.stringify(result)}`, { ...result }) : notFound()
    }
    const dir = await kit.load()
    const org = orgOf(dir)
    const visible = dir.active.filter(user => canSeePulse(org, actor, user.id))
    const match = isSelf(person) ? { ok: true as const, user: visible.find(user => user.id === actor.id) } : matchPerson(person, visible)
    if (!match.ok) {
      if (match.reason !== 'ambiguous') return notFound()
      // resolve's fallback and suggestions must never search the hidden branch either.
      const resolved = kit.resolve({ ...dir, active: visible, byId: new Map(visible.map(user => [user.id, user])) }, person, visible, 'пульс недоступен', 'person')
      if ('error' in resolved) return resolved.error
      return notFound()
    }
    if (!match.user) return notFound()
    const result = await readPerson(match.user.id, actor)
    if (!result) return notFound()
    return ok(`Пульс ${match.user.firstName} ${match.user.lastName} за ${result.from}–${result.to}.\n${JSON.stringify(result)}`, { ...result })
  })
}
