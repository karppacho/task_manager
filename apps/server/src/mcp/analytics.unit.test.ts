import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { calculatePulse, type Actor, type UserDto } from '@task-manager/shared/model'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiError } from '../http/errors'
import { currentActor } from '../modules/admin/guards'
import { loadPersonPulse, loadPulse, loadPulseForQuery, loadPersonPulseForQuery } from '../modules/pulse/service'
import { loadRating, loadRatingForQuery } from '../modules/rating/service'
import { WriteLimiter, type McpContext } from './common'
import { createMcpServer } from './server'

vi.mock('../modules/admin/guards', () => ({ currentActor: vi.fn() }))
vi.mock('../modules/pulse/service', () => ({ loadPulse: vi.fn(), loadPersonPulse: vi.fn(), loadPulseForQuery: vi.fn(), loadPersonPulseForQuery: vi.fn() }))
vi.mock('../modules/rating/service', () => ({ loadRating: vi.fn(), loadRatingForQuery: vi.fn() }))

const id = '11111111-1111-4111-8111-111111111111'
const actor: Actor = { id, role: 'member', isAdmin: false, rights: [] }
const person = { id, role: 'member', isAdmin: false, disabled: false, managerId: null, firstName: 'Иван', lastName: 'Тестов', login: 'ivan' } as UserDto
const initial = new Date('2026-11-10T21:05:00Z')
const empty = { period: 'week' as const, from: '2026-11-09', to: '2026-11-13', people: [] }
const figures = calculatePulse({ tasks: [], events: [], period: 'week', at: '2026-11-11', now: initial, userIds: [id] })[0]!

describe('MCP analytics adapters without a database', () => {
  let client: Client
  let server: ReturnType<typeof createMcpServer>
  let instant: Date
  let ctx: McpContext
  let workspace: ReturnType<typeof vi.fn>
  let take: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    vi.resetAllMocks()
    instant = initial
    workspace = vi.fn().mockResolvedValue({ users: [person], me: person, tasks: [], divisions: [], units: [], offices: [] })
    const limiter = new WriteLimiter(1)
    take = vi.spyOn(limiter, 'take')
    ctx = {
      actor, db: {} as McpContext['db'], services: { tasks: { workspace } } as unknown as McpContext['services'],
      limiter, now: () => instant, publicUrl: 'https://tasks.example.test', fileHosts: [], logError: vi.fn(), logInfo: vi.fn(),
    }
    vi.mocked(currentActor).mockResolvedValue(actor as Awaited<ReturnType<typeof currentActor>>)
    vi.mocked(loadRatingForQuery).mockResolvedValue({ period: 'week', from: empty.from, to: empty.to, rows: [], noTasks: [] })
    vi.mocked(loadPulse).mockResolvedValue(empty)
    vi.mocked(loadPersonPulse).mockResolvedValue({ period: 'week', from: empty.from, to: empty.to, person: figures })
    server = createMcpServer(ctx)
    client = new Client({ name: 'analytics-unit', version: '1.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await client.listTools()
  })

  afterEach(async () => { await client?.close(); await server?.close() })
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })

  it('publishes closed inputs, complete outputs and read-only annotations', async () => {
    const tools = (await client.listTools()).tools
    for (const name of ['get_rating', 'get_pulse', 'get_person_pulse']) {
      const tool = tools.find(tool => tool.name === name)!
      expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false })
      expect(tool.inputSchema.additionalProperties).toBe(false)
      expect(tool.inputSchema.properties!.period).toMatchObject({ enum: ['week', 'month', 'range', 'all'], default: 'week' })
      expect(tool.outputSchema).toBeDefined()
    }
  })

  it('passes API defaults and a fresh clock on every call, preserving empty responses', async () => {
    const rating = await call('get_rating')
    expect(rating.isError).toBeUndefined()
    expect(rating.structuredContent).toMatchObject({ rows: [], noTasks: [] })
    expect(loadRatingForQuery).toHaveBeenLastCalledWith(ctx.db, { period: 'week' }, initial, actor.id)
    const pulse = await call('get_pulse')
    expect(pulse.structuredContent).toEqual(empty)
    expect(loadPulse).toHaveBeenLastCalledWith(ctx.db, actor, 'week', undefined, initial)
    instant = new Date('2026-11-11T21:05:00Z')
    await call('get_rating', { period: 'month', at: '2026-02-28' })
    expect(loadRatingForQuery).toHaveBeenLastCalledWith(ctx.db, { period: 'month', at: '2026-02-28' }, instant, actor.id)
    expect(loadRating).not.toHaveBeenCalled()
    expect(take).not.toHaveBeenCalled()
  })

  it.each(['get_rating', 'get_pulse', 'get_person_pulse'])('%s rejects invalid periods, dates and unknown arguments before reading', async name => {
    for (const invalid of [{ period: 'year' }, { at: '2026-02-29' }, { at: '2026-04-31' }, { at: '10.11.2026' }, { at: null }, { extra: true }, { period: 'range' }, { period: 'all', at: '2026-01-01' }, { period: 'month', from: '2026-01-01', to: '2026-01-02' }, { period: 'range', from: '2026-02-01', to: '2026-01-01' }]) {
      const result = await call(name, { ...(name === 'get_person_pulse' ? { person: 'я' } : {}), ...invalid })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toMatchObject({ code: 'validation', category: 'validation' })
    }
    expect(currentActor).not.toHaveBeenCalled()
    expect(loadRating).not.toHaveBeenCalled()
    expect(loadRatingForQuery).not.toHaveBeenCalled()
    expect(loadPulse).not.toHaveBeenCalled()
    expect(loadPulseForQuery).not.toHaveBeenCalled()
    expect(loadPersonPulse).not.toHaveBeenCalled()
    expect(loadPersonPulseForQuery).not.toHaveBeenCalled()
  })

  it('uses the same range services, with runtime refinements after MCP shape validation', async () => {
    const query = { period: 'range' as const, from: '2025-01-01', to: '2026-11-11' }
    const rangedFigures = { ...figures, now: { ...figures.now, review: 2 } }
    vi.mocked(loadRatingForQuery).mockResolvedValue({ ...query, rows: [], noTasks: [] })
    vi.mocked(loadPulseForQuery).mockResolvedValue({ ...query, people: [rangedFigures] })
    vi.mocked(loadPersonPulseForQuery).mockResolvedValue({ ...query, person: rangedFigures })
    expect((await call('get_rating', query)).structuredContent).toMatchObject(query)
    expect((await call('get_pulse', query)).structuredContent).toMatchObject({ ...query, people: [rangedFigures] })
    expect((await call('get_person_pulse', { ...query, person: id })).structuredContent).toMatchObject({ ...query, person: rangedFigures })
    expect(loadRatingForQuery).toHaveBeenCalledWith(ctx.db, query, initial, actor.id)
    expect(loadPulseForQuery).toHaveBeenCalledWith(ctx.db, actor, query, initial)
    expect(loadPersonPulseForQuery).toHaveBeenCalledWith(ctx.db, actor, id, query, initial)
    expect(loadRating).not.toHaveBeenCalled()
    expect(loadPulse).not.toHaveBeenCalled()
    expect(loadPersonPulse).not.toHaveBeenCalled()
  })

  it('passes explicit IDs directly to the service and refreshes the actor before each read', async () => {
    const fresh = { ...actor, rights: ['see_pulse' as const] }
    vi.mocked(currentActor).mockResolvedValue(fresh)
    const result = await call('get_person_pulse', { person: id, period: 'month', at: '2024-02-29' })
    expect(result.isError).toBeUndefined()
    expect(loadPersonPulse).toHaveBeenCalledWith(ctx.db, fresh, id, 'month', '2024-02-29', initial)
    expect(workspace).not.toHaveBeenCalled()
    expect(take).not.toHaveBeenCalled()
  })

  it('resolves self and a name without changing service figures', async () => {
    for (const input of ['я', 'Иван']) {
      const result = await call('get_person_pulse', { person: input })
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toMatchObject({ person: figures })
      expect(loadPersonPulse).toHaveBeenLastCalledWith(ctx.db, actor, id, 'week', undefined, initial)
    }
  })

  it('uses the shared error envelope for missing/forbidden people and service failures', async () => {
    vi.mocked(loadPersonPulse).mockResolvedValue(null)
    const missing = await call('get_person_pulse', { person: id })
    expect(missing.structuredContent).toMatchObject({ code: 'not_found', category: 'not_found' })
    vi.mocked(loadPulse).mockRejectedValue(apiError(401, 'unauthorized'))
    const unauthorized = await call('get_pulse')
    expect(unauthorized.isError).toBe(true)
    expect(unauthorized.structuredContent).toMatchObject({ code: 'unauthorized' })
  })
})
