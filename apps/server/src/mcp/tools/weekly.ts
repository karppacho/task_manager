import { LOAD_LEVEL_LABELS, LOAD_LEVELS } from '@task-manager/shared/model'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { ApiHttpError } from '../../http/errors'
import { loadBriefWorkloads } from '../../modules/pulse/workload'
import { currentAwards } from '../../modules/rating/awards'
import { castVote, currentPoll } from '../../modules/rating/poll'
import { nameMap } from '../../modules/rating/service'
import { defineTool, IDEMPOTENT, ok, READ_ONLY, type Kit } from '../common'

const Person = z.strictObject({ id: z.uuid(), name: z.string() })
const Award = Person.extend({ place: z.number().int(), points: z.number() })
const Awards = z.strictObject({
  from: z.string(), to: z.string(), published_at: z.string(), expires_at: z.string(),
  rows: z.array(Award), colleagues_winner: Person.nullable(),
})
const Poll = z.strictObject({
  id: z.uuid(), week_from: z.string(), opened_at: z.string(), closed_at: z.string().nullable(),
  voted: z.boolean(), winner: Person.nullable(), candidates: z.array(Person),
})

const person = (names: Map<string, string>, id: string) => ({ id, name: names.get(id) ?? 'Сотрудник' })

export function registerWeeklyTools(server: McpServer, kit: Kit): void {
  const { ctx } = kit

  defineTool(server, kit, 'get_weekly_awards', {
    title: 'Награды недели', description: 'Опубликованная пятёрка недели и победитель по мнению коллег в направлении пользователя. До публикации или по истечении наград awards пусто.',
    strictInput: true, input: {}, output: { awards: Awards.nullable() }, annotations: READ_ONLY,
  }, async () => {
    const publication = await currentAwards(ctx.db, ctx.actor.id, ctx.now())
    if (!publication) return ok('Действующих наград недели пока нет.', { awards: null })
    const names = await nameMap(ctx.db)
    const { result } = publication
    const rows = result.rows.map(row => ({ ...person(names, row.userId), place: row.place, points: row.points }))
    const winner = result.colleagues ? person(names, result.colleagues.userId) : null
    const awards = { from: result.from, to: result.to, published_at: publication.publishedAt, expires_at: publication.expiresAt, rows, colleagues_winner: winner }
    const lines = [`Награды за ${result.from} — ${result.to}`, ...rows.map(row => `${row.place}. ${row.name} — ${row.points} балл(ов)`)]
    if (winner) lines.push(`Победитель по мнению коллег — ${winner.name}.`)
    return ok(lines.join('\n'), { awards })
  })

  defineTool(server, kit, 'get_colleague_poll', {
    title: 'Опрос о коллеге недели', description: 'Текущий опрос, доступные кандидаты, факт вашего участия и опубликованный победитель. При совпадающих именах уточни выбор. Для голосования используй полученные id опроса и кандидата.',
    strictInput: true, input: {}, output: { poll: Poll.nullable() }, annotations: READ_ONLY,
  }, async () => {
    const { poll, candidateIds = [] } = await currentPoll(ctx.db, ctx.actor.id, ctx.now())
    if (!poll) return ok('Опрос этой недели пока не открыт.', { poll: null })
    const names = await nameMap(ctx.db)
    const candidates = candidateIds.map(id => person(names, id))
    const winner = poll.winnerId ? person(names, poll.winnerId) : null
    const lines = [`Опрос недели с ${poll.weekFrom} (poll_id ${poll.id}).`]
    if (poll.closedAt) lines.push(winner ? `Опрос закрыт. Победитель — ${winner.name}.` : 'Опрос закрыт без победителя.')
    else if (poll.voted) lines.push('Ваш голос уже учтён.')
    else if (candidates.length) lines.push(...candidates.map(row => `${row.name} (candidate_id ${row.id})`))
    else lines.push('Доступных кандидатов пока нет.')
    return ok(lines.join('\n'), { poll: { id: poll.id, week_from: poll.weekFrom, opened_at: poll.openedAt, closed_at: poll.closedAt, voted: poll.voted, candidates, winner } })
  })

  defineTool(server, kit, 'vote_for_colleague', {
    title: 'Проголосовать за коллегу', description: 'Один анонимный голос за неделю. Голосуй только за явно выбранного пользователем кандидата из get_colleague_poll. После обрыва проверь voted там же. При повторе учтённого голоса сервис сообщит об этом.',
    strictInput: true, input: { poll_id: z.uuid(), candidate_id: z.uuid() }, output: { poll_id: z.uuid(), voted: z.literal(true) }, annotations: IDEMPOTENT,
  }, async ({ poll_id, candidate_id }) => {
    // The voter marker serializes retries. Do not store the candidate in an MCP execution receipt or diagnostic.
    try {
      await castVote(ctx.db, ctx.actor.id, candidate_id, ctx.now(), poll_id)
    } catch (error) {
      if (error instanceof ApiHttpError) throw error
      throw new Error('Сбой записи анонимного голоса')
    }
    return ok('Ваш голос учтён.', { poll_id, voted: true })
  })

  defineTool(server, kit, 'get_brief_workloads', {
    title: 'Краткая загрузка сотрудников', description: 'Статусы «Свободен», «Загружен» и «Перегружен» при назначении задач. По умолчанию все действующие сотрудники. Для выборки передай person_ids из list_people.',
    strictInput: true, input: { person_ids: z.array(z.uuid()).max(200).optional() },
    output: { people: z.array(Person.extend({ workload: z.enum(LOAD_LEVELS) })) }, annotations: READ_ONLY,
  }, async ({ person_ids }) => {
    const workloads = await loadBriefWorkloads(ctx.db, person_ids, ctx.now())
    const names = await nameMap(ctx.db)
    const people = Object.entries(workloads).map(([id, workload]) => ({ ...person(names, id), workload }))
    const text = people.map(row => `${row.name} (${row.id}) — ${LOAD_LEVEL_LABELS[row.workload]}`).join('\n')
    return ok(text || 'Нет данных о загрузке выбранных сотрудников.', { people })
  })
}
