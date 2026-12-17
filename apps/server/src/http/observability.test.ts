import { describe, expect, it } from 'vitest'
import { buildApp } from '../app'
import { loadConfig } from '../config'
import { clientRunId, LogBudget, ServerObservability } from './observability'

describe('bounded server observability', () => {
  it('returns its own request id and aggregates route templates without leaking address, body, credentials or headers', async () => {
    const lines: string[] = []
    const app = buildApp(loadConfig({ NODE_ENV: 'test' }), { observability: true, logStream: { write: (line) => { lines.push(line) } } })
    app.post('/api/example/:id', async () => ({ ok: true }))
    const response = await app.inject({ method: 'POST', url: '/api/example/SECRET-PATH?q=SECRET-QUERY',
      headers: { 'x-request-id': 'FORGED', 'request-id': 'ALSO-FORGED', 'user-agent': 'SECRET-UA', authorization: 'SECRET-AUTH' }, payload: { token: 'SECRET-BODY' } })
    expect(response.headers['x-request-id']).toMatch(/^[a-f0-9-]{36}$/)
    app.observability!.flush()
    const aggregate = lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'server minute')
    expect(aggregate.http).toEqual([expect.objectContaining({ route: '/api/example/:id', method: 'POST', count: 1, status: 200 })])
    expect(aggregate.inflight).toBe(0)
    expect(lines.join('')).not.toMatch(/SECRET|FORGED/)
    await app.close()
  })
  it('bounds WS detail lines but counts every short socket, reason and frame; duplicate close is idempotent', async () => {
    const lines: string[] = []
    const app = buildApp(loadConfig({ NODE_ENV: 'test' }), { logStream: { write: (line) => { lines.push(line) } } })
    let at = 0
    const observer = new ServerObservability(app, new LogBudget(() => at), () => at)
    for (let i = 0; i < 200; i++) {
      const socket = observer.wsOpen({ requestId: `req-${i}`, runId: 'run_12345', protocol: 2 })
      socket.sent(50); socket.reason('buffer-limit'); at += 10; socket.close(1006); socket.close(1006)
    }
    observer.flush()
    const records = lines.map((line) => JSON.parse(line))
    expect(records.filter((line) => line.msg === 'websocket lifecycle')).toHaveLength(20)
    expect(records.find((line) => line.msg === 'server minute').ws).toMatchObject({ active: 0, opened: 200, short: 200, frames: 200, bytes: 10_000, samplesDropped: 380, closed: { 'buffer-limit': 200 } })
    await app.close()
  })
  it('suppresses storms with a constant-size budget, reports loss, preserves fatal and reserved aggregate lines', () => {
    let at = 0
    const budget = new LogBudget(() => at)
    expect(Array.from({ length: 1000 }, () => budget.take(30)).filter(Boolean)).toHaveLength(80)
    expect(Array.from({ length: 100 }, () => budget.take(50)).filter(Boolean)).toHaveLength(40)
    expect(budget.take(60)).toBe(true)
    expect(budget.take(30, true)).toBe(true)
    expect(budget.drain()).toBe(980)
    expect(budget.drain()).toBe(0)
    at = 1000; expect(budget.take(30)).toBe(true); expect(budget.take(30)).toBe(false)
    expect(budget.take(50)).toBe(true); expect(budget.take(50)).toBe(false)
    expect(clientRunId('VALID_run-id')).toBe('VALID_run-id')
    expect(clientRunId('secret/token')).toBeUndefined()
  })

  it('counts fast workspace responses for the server actor across runs but emits only anomalous accounts', async () => {
    const lines: string[] = []
    const app = buildApp(loadConfig({ NODE_ENV: 'test' }), { observability: true, logStream: { write: (line) => { lines.push(line) } } })
    app.decorateRequest('actor', null)
    app.addHook('onRequest', async (request) => {
      request.actor = { id: 'server-account', role: 'owner', isAdmin: false, rights: [], sessionId: 'NOT-LOGGED' }
    })
    app.get('/api/workspace', async () => ({ tasks: [] }))
    for (let i = 0; i < 7; i++) await app.inject({ url: '/api/workspace', headers: { 'x-tm-page-run': `different_run_${i}` } })
    app.observability!.flush()
    const aggregate = lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'server minute')
    expect(aggregate.accounts).toMatchObject({ scope: 'account-all-clients', tracked: 1, eventsOverflow: 0,
      anomalous: [{ actorId: 'server-account', role: 'owner', workspace: 7 }] })
    expect(lines.join('')).not.toMatch(/NOT-LOGGED|different_run/)
    await app.close()
  })

  it('caps account cardinality and reports overflow without dropping the global WS totals', async () => {
    const lines: string[] = []
    const app = buildApp(loadConfig({ NODE_ENV: 'test' }), { logStream: { write: (line) => { lines.push(line) } } })
    const observer = new ServerObservability(app, new LogBudget())
    for (let i = 0; i < 300; i++) observer.wsOpen({ requestId: `req-${i}`, protocol: 2, actorId: `actor-${i}`, role: 'member' }).close(1000)
    observer.flush()
    const aggregate = lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'server minute')
    expect(aggregate.accounts).toMatchObject({ tracked: 128, eventsOverflow: 344, anomalous: [] })
    expect(aggregate.ws).toMatchObject({ opened: 300, active: 0, short: 300 })
    await app.close()
  })

  it('counts a prematurely closed response once as aborted rather than later treating its 200 as a completed transfer', async () => {
    const lines: string[] = []
    const app = buildApp(loadConfig({ NODE_ENV: 'test' }), { observability: true, logStream: { write: (line) => { lines.push(line) } } })
    app.get('/api/interrupted', async (_request, reply) => { reply.raw.emit('close'); return { ok: true } })
    await expect(app.inject({ url: '/api/interrupted' })).rejects.toThrow('response destroyed before completion')
    app.observability!.flush()
    const aggregate = lines.map((line) => JSON.parse(line)).find((line) => line.msg === 'server minute')
    expect(aggregate.outcomes).toEqual({ completed: 0, aborted: 1, timeout: 0 })
    expect(aggregate.http).toEqual([expect.objectContaining({ count: 1, status: 0, outcome: 'aborted' })])
    expect(aggregate.inflight).toBe(0)
    await app.close()
  })
})
