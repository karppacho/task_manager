import type { FastifyInstance } from 'fastify'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { context, endpointOf, HEADER, parseId, ServerObservations, type ServerTrace } from './trace'

export function serverHooks(app: FastifyInstance, observations: ServerObservations): void {
  const mark = (name: 'afterAuthAndEarlyHooks' | 'preHandler' | 'preSerialization' | 'onSend', raw: IncomingMessage) => {
    observations.safe(() => {
      const store = context.getStore()
      if (store) store.trace[name] ??= observations.now()
      else if (raw.headers[HEADER]) observations.fail('lost-http-context')
    })
  }
  app.addHook('onRequest', async (request) => { mark('afterAuthAndEarlyHooks', request.raw) })
  app.addHook('preHandler', async (request) => { mark('preHandler', request.raw) })
  app.addHook('preSerialization', async (request, _reply, payload) => { mark('preSerialization', request.raw); return payload })
  app.addHook('onSend', async (request, _reply, payload) => { mark('onSend', request.raw); return payload })
}

// Call AFTER ready and BEFORE listen. Node dispatch is wrapped; Fastify inject does not exercise this boundary.
export function rawEntry(app: FastifyInstance, observations: ServerObservations): () => void {
  const server = app.server
  const listeners = server.rawListeners('request')
  if (listeners.length !== 1 || server.listening) throw new Error('Observer requires one ready, not-listening request dispatcher')
  const original = listeners[0]!
  function wrapped(this: unknown, request: IncomingMessage, response: ServerResponse) {
    let trace: ServerTrace | undefined
    observations.safe(() => {
      const parsed = parseId(request.headers[HEADER], observations.nonce)
      const endpoint = endpointOf(request.method ?? '', request.url ?? '')
      if (parsed && endpoint) {
        const row: ServerTrace = { ...parsed, endpoint, raw: observations.now(), queries: [], acquires: [] }
        if (observations.add(row)) trace = row
      } else if (!request.headers[HEADER] && request.method === 'GET' && request.url === '/api/health') observations.untracedHealth++
      else observations.fail('unknown-http-entry')
      if (trace) {
        const row = trace
        response.once('finish', () => observations.safe(() => { row.finish = observations.now(); row.status = response.statusCode }))
        response.once('close', () => observations.safe(() => { row.close = observations.now() }))
      }
    })
    // run(undefined) is intentional: a keep-alive/untraced request cannot inherit the previous user's store.
    return context.run(trace ? { trace } : undefined, () => original.call(this, request, response))
  }
  const upgrade = (request: IncomingMessage) => observations.safe(() => {
    if (request.url === '/api/ws?v=2' && !request.headers[HEADER]) { observations.upgrades++; observations.onPhase('startup') }
    else observations.fail('unknown-upgrade')
    if (context.getStore()) observations.fail('upgrade-in-http-context')
  })
  server.removeListener('request', original)
  server.on('request', wrapped)
  server.prependListener('upgrade', upgrade) // count only; never move/wrap the app's upgrade listeners
  return () => {
    if (server.rawListeners('request').length !== 1 || server.rawListeners('request')[0] !== wrapped) observations.fail('raw-wrapper-replaced')
    else {
      server.removeListener('request', wrapped)
      server.on('request', original as (...args: any[]) => void)
    }
    server.removeListener('upgrade', upgrade)
  }
}
