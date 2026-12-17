import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Api, cookieOf, jsonOf, labelOf } from './http'

describe('the label of a request', () => {
  it('drops ids and the query, so requests of a kind are counted together', () => {
    expect(labelOf('POST', '/api/chats/3f2c9d3e-5a41-4c3b-9d77-0e0b6f2a1c11/messages')).toBe('POST /api/chats/:id/messages')
    expect(labelOf('PATCH', '/api/tasks/3F2C9D3E-5A41-4C3B-9D77-0E0B6F2A1C11')).toBe('PATCH /api/tasks/:id')
    expect(labelOf('GET', '/api/notifications?before=2026-11-03&limit=30')).toBe('GET /api/notifications')
    expect(labelOf('GET', '/api/chats/general/messages')).toBe('GET /api/chats/general/messages')
  })

  it('writes the cookie of a person the way load:seed makes the session', () => {
    expect(cookieOf('emp001')).toBe('tm_session=tok-emp001')
  })
})

describe('the HTTP client of the load commands', () => {
  let server: http.Server
  let base: string
  let api: Api

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        if (request.url === '/slow') {
          setTimeout(() => response.end('late'), 300)
          return
        }
        if (request.url === '/stuck') {
          setTimeout(() => response.end('never'), 5000).unref()
          return
        }
        if (request.url === '/big') {
          response.end(Buffer.alloc(100_000, 'a'))
          return
        }
        response.setHeader('Content-Type', 'application/json')
        response.end(
          JSON.stringify({
            method: request.method,
            url: request.url,
            cookie: request.headers.cookie ?? null,
            encoding: request.headers['accept-encoding'] ?? null,
            type: request.headers['content-type'] ?? null,
            length: request.headers['content-length'] ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    api = new Api(base)
  })

  afterAll(async () => {
    api.close()
    await new Promise((resolve) => server.close(resolve))
  })

  it('sends the cookie, asks for no compression, and sends a JSON body with its length', async () => {
    const reply = await api.request('POST', '/echo?x=1', { cookie: cookieOf('owner'), json: { body: 'Привет, ёж' } })
    expect(reply.status).toBe(200)
    const echoed = jsonOf<Record<string, string | null>>(reply)!
    expect(echoed).toMatchObject({ method: 'POST', url: '/echo?x=1', cookie: 'tm_session=tok-owner', encoding: 'identity', type: 'application/json' })
    expect(JSON.parse(echoed.body!)).toEqual({ body: 'Привет, ёж' })
    expect(Number(echoed.length)).toBe(Buffer.byteLength(echoed.body!)) // bytes, not characters
  })

  it('counts the bytes of the answer as they came', async () => {
    const reply = await api.request('GET', '/big')
    expect(reply.bytes).toBe(100_000)
    expect(reply.body).toHaveLength(100_000)
  })

  it('times a request from sending to the last byte', async () => {
    const reply = await api.request('GET', '/slow')
    expect(reply.status).toBe(200)
    expect(reply.ms).toBeGreaterThanOrEqual(250)
    expect(reply.ms).toBeLessThan(5000)
  })

  it('does not send a body or a cookie when there is none', async () => {
    const echoed = jsonOf<Record<string, string | null>>(await api.request('GET', '/echo'))!
    expect(echoed).toMatchObject({ cookie: null, type: null, length: null, body: '' })
  })

  it('answers with status 0 and a reason when nobody listens, instead of throwing', async () => {
    const lonely = new Api('http://127.0.0.1:1')
    try {
      const reply = await lonely.request('GET', '/api/workspace')
      expect(reply.status).toBe(0)
      expect(reply.error).toBeTruthy()
      expect(reply.bytes).toBe(0)
    } finally {
      lonely.close()
    }
  })

  it('gives up after the time asked and says so', async () => {
    const reply = await api.request('GET', '/stuck', { timeoutMs: 100 })
    expect(reply.status).toBe(0)
    expect(reply.error).toContain('нет ответа')
    expect(reply.ms).toBeLessThan(4000)
  })

  it('reads JSON, and takes what is not JSON for nothing', async () => {
    expect(jsonOf({ body: Buffer.from('{"a":1}') })).toEqual({ a: 1 })
    expect(jsonOf({ body: Buffer.from('<html>Tuna</html>') })).toBeNull()
    expect(jsonOf({ body: Buffer.alloc(0) })).toBeNull()
  })

  it('names the live channel by the address of the server, in the protocol of the web app', () => {
    expect(new Api('http://127.0.0.1:3312').wsUrl).toBe('ws://127.0.0.1:3312/api/ws?v=2')
    expect(new Api('https://tasks.example.com').wsUrl).toBe('wss://tasks.example.com/api/ws?v=2')
  })
})
