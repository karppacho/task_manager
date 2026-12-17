import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import http from 'node:http'
import { Api, cookieOf } from '../../cli/load/http'
import { context, HEADER, ServerObservations } from './trace'
import { rawEntry, serverHooks } from './server'
import { observeClient } from './client'

const nonce = 'a'.repeat(32)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('actual TCP dispatch/client controls, no Task manager runtime or DB', () => {
  it('observes raw entry before delayed auth; concurrent IDs and untraced keep-alive requests cannot inherit context', async () => {
    const app = Fastify(); const obs = new ServerObservations(nonce); const authIds: (string | undefined)[] = []
    app.addHook('onRequest', async (request) => {
      const store = context.getStore(); authIds.push(store?.trace.id)
      if (request.url !== '/api/health') {
        const start = performance.now(); await sleep(4)
        obs.query(store, 'auth', start, false, 1)
      }
    })
    serverHooks(app, obs)
    app.get('/api/workspace', async () => ({ ok: true }))
    app.get('/api/health', async () => ({ ok: true }))
    await app.ready(); const original = app.server.rawListeners('request')[0]; const restore = rawEntry(app, obs)
    const agent = new http.Agent({ keepAlive: true })
    try {
      await app.listen({ host: '127.0.0.1', port: 0 }); const address = app.server.address() as { port: number }
      const call = (path: string, id?: string) => new Promise<void>((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: address.port, path, agent, headers: id ? { [HEADER]: id } : {} }, (response) => { response.resume(); response.once('end', resolve) }).once('error', reject)
      })
      await Promise.all([call('/api/workspace', `${nonce}:startup:1`), call('/api/workspace', `${nonce}:startup:2`)])
      await call('/api/health')
      expect(new Set(authIds.slice(0, 2)).size).toBe(2); expect(authIds[2]).toBeUndefined()
      for (const row of obs.requests) {
        expect(row.raw).toBeLessThanOrEqual(row.queries[0]!.start)
        expect(row.queries[0]!.end).toBeLessThanOrEqual(row.afterAuthAndEarlyHooks!)
        expect(row.afterAuthAndEarlyHooks!).toBeLessThanOrEqual(row.preHandler!)
        expect(row.onSend!).toBeLessThanOrEqual(row.finish!)
      }
      expect(obs.untracedHealth).toBe(1); expect(obs.failures.size).toBe(0); expect(context.getStore()).toBeUndefined()
    } finally { agent.destroy(); await app.close(); restore() }
    expect(app.server.rawListeners('request')).toEqual([original])
  })

  it('does not claim inject as a raw TCP control', async () => {
    const app = Fastify(); const obs = new ServerObservations(nonce)
    serverHooks(app, obs); app.get('/api/workspace', async () => ({ ok: true }))
    await app.ready(); const restore = rawEntry(app, obs)
    try {
      expect((await app.inject({ url: '/api/workspace', headers: { [HEADER]: `${nonce}:measure:1` } })).statusCode).toBe(200)
      expect(obs.requests).toHaveLength(0); expect(obs.failures.has('lost-http-context')).toBe(true)
    } finally { await app.close(); restore() }
  })
  it('does not duplicate the original dispatcher over a later request handler', async () => {
    const app = Fastify(); const obs = new ServerObservations(nonce)
    await app.ready(); const restore = rawEntry(app, obs)
    const later = () => {}
    app.server.removeAllListeners('request'); app.server.on('request', later)
    restore()
    expect(app.server.rawListeners('request')).toEqual([later]); expect(obs.failures.has('raw-wrapper-replaced')).toBe(true)
    await app.close()
  })
  it('restores its own HTTP patch independently and preserves a later Api replacement', () => {
    const originalApi = Api.prototype.request; const originalHttp = http.request
    const observer = observeClient(Api, nonce, 1)
    const later: typeof originalApi = function (this: Api, ...args) { return originalApi.apply(this, args) }
    Api.prototype.request = later
    try {
      observer.close()
      expect(http.request).toBe(originalHttp); expect(Api.prototype.request).toBe(later)
      expect(observer.failures.has('api-wrapper-replaced')).toBe(true)
    } finally { Api.prototype.request = originalApi; http.request = originalHttp }
  })

  it('keeps late descendant query ancestry after response finish and rejects unknown HTTP trace without persisting it', async () => {
    const app = Fastify(); const obs = new ServerObservations(nonce)
    let background: Promise<void> = Promise.resolve()
    app.addHook('onRequest', async () => { obs.query(context.getStore(), 'auth', performance.now(), false, 1) })
    serverHooks(app, obs)
    app.get('/api/workspace', async () => {
      const store = context.getStore()
      background = sleep(15).then(() => { expect(context.getStore()).toBe(store); obs.query(context.getStore(), 'notifications', performance.now(), false, 2) })
      return { ok: true }
    })
    await app.ready(); const restore = rawEntry(app, obs)
    try {
      await app.listen({ host: '127.0.0.1', port: 0 }); const port = (app.server.address() as { port: number }).port
      const call = (id: string) => new Promise<void>((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/api/workspace', headers: { [HEADER]: id } }, (r) => { r.resume(); r.once('end', resolve) }).once('error', reject) })
      await call(`${nonce}:run:1`); await background
      expect(obs.report().requests[0]!.queries.at(-1)!.ancestry).toBe('post-response')
      await call('SECRET invalid nonce'); await background
      expect(obs.failures.has('unknown-http-entry')).toBe(true)
      expect(JSON.stringify(obs.report())).not.toContain('SECRET')
    } finally { await app.close(); restore() }
  })

  it('preserves actual Api Reply identity/ms; existing validation runs once outside Reply.ms; WS-style unscoped transport is untouched', async () => {
    const server = http.createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json')
      setTimeout(() => response.end(request.url === '/api/workspace' ? '{"ok":true}' : 'SECRET malformed'), 3)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const port = (server.address() as { port: number }).port
    let parsed = 0; let originalReply: unknown
    const native = Api.prototype.request
    Api.prototype.request = function (...args) { return native.apply(this, args).then((reply) => { originalReply = reply; return reply }) }
    const api = new Api(`http://127.0.0.1:${port}`)
    const observer = observeClient(Api, nonce, port, (body) => { parsed++; const until = performance.now() + 3; while (performance.now() < until) {} JSON.parse(body.toString('utf8')) })
    try {
      const reply = await api.request('GET', '/api/workspace', { cookie: cookieOf('owner') })
      expect(reply).toBe(originalReply); expect(parsed).toBe(1)
      const row = observer.rows[0]!
      expect(row.originalReplyMs).toBe(reply.ms); expect(row.enqueue).toBeLessThanOrEqual(row.socket!)
      expect(row.writeFinish!).toBeLessThanOrEqual(row.headers!); expect(row.headers!).toBeLessThanOrEqual(row.bodyEnd!)
      expect(row.bodyEnd!).toBeLessThanOrEqual(row.nativeReplyResolved!); expect(row.gateEnd! - row.gateStart!).toBeGreaterThanOrEqual(3)
      expect(row.gateEnd!).toBeLessThanOrEqual(row.complete!)
      await api.request('GET', '/api/chats/unread', { cookie: cookieOf('emp001') })
      expect(parsed).toBe(2); expect(observer.probe.httpJsonErrors).toBe(1)
      for (const login of ['dir01', 'mgr01']) await api.request('GET', '/api/workspace', { cookie: cookieOf(login) })
      expect(observer.rows.slice(-2).map((r) => r.login)).toEqual(['dir01', 'mgr01'])
      const seen = await new Promise<unknown>((resolve, reject) => { const request = http.get({ host: '127.0.0.1', port, path: '/api/workspace' }, (response) => { response.resume(); response.once('end', () => resolve(request.getHeader(HEADER))) }).once('error', reject) })
      expect(seen).toBeUndefined(); expect(observer.rows).toHaveLength(4); expect(observer.failures.size).toBe(0)
      expect(JSON.stringify(observer.report())).not.toContain('SECRET')
    } finally { observer.close(); api.close(); Api.prototype.request = native; await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve())) }
  })
})
