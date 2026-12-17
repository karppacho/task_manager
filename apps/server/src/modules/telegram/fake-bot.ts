import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeCall {
  path: string
  body: Record<string, any>
}

/**
 * A Bot API of our own on a free local port (tests only): the client is pointed at it the way TELEGRAM_API_URL
 * points at a proxy. `respond` decides an answer; without it every call succeeds. getUpdates returns `updates` once.
 */
export function fakeBotApi() {
  const calls: FakeCall[] = []
  const state = { respond: null as null | ((call: FakeCall, res: ServerResponse) => void), updates: [] as unknown[] }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const call = { path: req.url ?? '', body: raw ? JSON.parse(raw) : {} }
      calls.push(call)
      if (state.respond) return state.respond(call, res)
      const result = call.path.endsWith('/getUpdates') ? state.updates.splice(0) : { message_id: 1 }
      res.setHeader('content-type', 'application/json').end(JSON.stringify({ ok: true, result }))
    })
  })
  return {
    calls,
    state,
    /** The messages sent so far: chat and text. */
    sent: () => calls.filter((call) => call.path.endsWith('/sendMessage')).map((call) => ({ chatId: call.body.chat_id as number, text: call.body.text as string })),
    reset() {
      calls.length = 0
      state.respond = null
      state.updates.length = 0
    },
    listen: () => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  }
}

/** Answers every call with an HTTP error of the Bot API. */
export const failWith = (status: number, extra: Record<string, unknown> = {}) => (_call: FakeCall, res: ServerResponse) => {
  res.statusCode = status
  res.end(JSON.stringify({ ok: false, description: 'test failure', ...extra }))
}
