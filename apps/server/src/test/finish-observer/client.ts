import http, { type RequestOptions, type IncomingMessage } from 'node:http'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Api, Reply } from '../../cli/load/http'
import { emptyProbe } from '../finish-load/contract'
import { CAPS, endpointOf, HEADER, validNonce, type Endpoint, type Phase } from './trace'

export interface ClientTrace {
  id: string; phase: Phase; endpoint: Endpoint; login: string; enqueue: number
  socket?: number; writeFinish?: number; headers?: number; bodyEnd?: number
  nativeReplyResolved?: number; gateStart?: number; gateEnd?: number; complete?: number
  originalReplyMs?: number; status?: number; bytes?: number
}
type ApiClass = { prototype: Pick<Api, 'request'> }
const active = new AsyncLocalStorage<ClientTrace>()
export function observeClient(ApiClass: ApiClass, nonce: string, port: number, validate: ((body: Buffer) => void) | null = (body) => { JSON.parse(body.toString('utf8')) }) {
  if (!validNonce(nonce)) throw new Error('Invalid diagnostic nonce')
  const rows: ClientTrace[] = []
  const failures = new Set<string>()
  const probe = emptyProbe()
  const originalApi = ApiClass.prototype.request
  const originalHttp = http.request
  let phase: Phase = 'startup'
  let sequence = 0
  const now = () => performance.now()
  const safe = (work: () => void) => { try { work() } catch { failures.add('client-observer-internal') } }
  // Api.request uses this exact options+callback overload. All other calls (notably WS) pass untouched.
  const wrappedHttp = function (this: unknown, ...args: any[]) {
    const row = active.getStore()
    if (!row) return originalHttp.apply(this, args as any)
    const options = args[0] as RequestOptions
    if (!options || typeof options !== 'object' || options.hostname !== '127.0.0.1' || Number(options.port) !== port || typeof args[1] !== 'function' || args.length !== 2) {
      failures.add('unsupported-http-call'); return originalHttp.apply(this, args as any)
    }
    const callback = args[1]
    const request = (originalHttp as (options: RequestOptions, callback: (response: IncomingMessage) => void) => http.ClientRequest).call(this, { ...options, headers: { ...options.headers, [HEADER]: row.id } }, function (this: unknown, response: IncomingMessage) {
      safe(() => { row.headers = now(); row.status = response.statusCode; response.prependOnceListener('end', () => safe(() => { row.bodyEnd = now() })) })
      return callback.call(this, response)
    })
    request.once('socket', () => safe(() => { row.socket = now() }))
    request.once('finish', () => safe(() => { row.writeFinish = now() }))
    return request
  } as typeof http.request
  http.request = wrappedHttp
  ApiClass.prototype.request = function (this: Api, ...args: Parameters<Api['request']>): Promise<Reply> {
    const endpoint = endpointOf(args[0], args[1])
    const login = args[2]?.cookie?.match(/^tm_session=tok-(owner|dir[0-9]{2}|mgr[0-9]{2}|emp[0-9]{3})$/)?.[1]
    if (!endpoint || !login || rows.length >= CAPS.requests) {
      failures.add(!endpoint ? 'unknown-client-endpoint' : !login ? 'unknown-client-identity' : 'client-request-cap')
      return originalApi.apply(this, args)
    }
    const row: ClientTrace = { id: `${nonce}:${phase}:${++sequence}`, phase, endpoint, login, enqueue: now() }
    rows.push(row)
    // Keep original synchronous throws. The existing harness already awaits and validates this same Reply exactly once.
    const result = active.run(row, () => originalApi.apply(this, args))
    return result.then((reply) => {
      safe(() => { row.nativeReplyResolved = now(); row.originalReplyMs = reply.ms; row.status = reply.status; row.bytes = reply.bytes })
      if (reply.status >= 500) probe.http5xx++
      if (validate && reply.status > 0 && ![204, 205, 304].includes(reply.status)) {
        row.gateStart = now()
        try { validate(reply.body) } catch { probe.httpJsonErrors++ }
        finally { row.gateEnd = now() }
      }
      row.complete = now()
      return reply
    }, (error) => { safe(() => { row.complete = now(); failures.add('api-rejected') }); throw error })
  }
  const wrappedApi = ApiClass.prototype.request
  return {
    rows, failures, probe,
    phase(value: Phase) { phase = value },
    report() { return { requests: rows, failures: [...failures], probe,
      meaning: { originalReplyMs: 'unchanged native Api.request time through existing body assembly', socket: 'Api entry to socket assignment includes native preparation/JSON stringify and agent scheduling, not pure agent queue',
        writeFinish: 'local stream write completion; not server receipt', bodyEnd: 'transport end listener before native Buffer.concat',
        nativeReplyResolved: 'native Promise continuation after body assembly', gateJsonValidation: 'existing harness UTF8 decode + JSON validation; outside Reply.ms',
        complete: 'observer wrapper completion after existing validation', parse: 'no isolated parse timing; cold facts/startup parsing outside Reply.ms remains unobserved' } } },
    close() {
      if (http.request !== wrappedHttp) failures.add('http-wrapper-replaced')
      else http.request = originalHttp
      if (ApiClass.prototype.request !== wrappedApi) failures.add('api-wrapper-replaced')
      else ApiClass.prototype.request = originalApi
    },
  }
}
