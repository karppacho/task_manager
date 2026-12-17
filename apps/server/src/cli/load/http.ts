// A small HTTP client for the load commands: keep-alive, no compression asked for (the server sends none, and the commands count
// the bytes of the answer as they are), the time of a request from sending to the last byte of the answer.
import http from 'node:http'
import https from 'node:https'
import { LIVE_PROTOCOL } from '@task-manager/shared/model'

export interface Reply {
  /** 0: no answer at all (the connection failed or timed out; see `error`). */
  status: number
  ms: number
  bytes: number
  body: Buffer
  error?: string
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const NOTHING = Buffer.alloc(0)

/** «GET /api/chats/:id/messages»: the address without ids and query, so requests of a kind count together. */
export function labelOf(method: string, path: string): string {
  return `${method} ${path.split('?')[0]!.replace(UUID, ':id')}`
}

/** The cookie a check stand's session is opened with (load:seed makes a session tok-<login> for everyone). */
export const cookieOf = (login: string): string => `tm_session=tok-${login}`

export interface RequestOptions {
  cookie?: string
  json?: unknown
  timeoutMs?: number
}

export class Api {
  private readonly origin: URL
  private readonly agent: http.Agent | https.Agent

  constructor(base: string) {
    this.origin = new URL(base)
    const options = { keepAlive: true, maxSockets: 256 }
    this.agent = this.origin.protocol === 'https:' ? new https.Agent(options) : new http.Agent(options)
  }

  /** Where the live channel is: ws://host:port/api/ws?v=2 — the protocol of the web app, which has the task in `task.changed`. */
  get wsUrl(): string {
    return `${this.origin.protocol === 'https:' ? 'wss' : 'ws'}://${this.origin.host}/api/ws?v=${LIVE_PROTOCOL}`
  }

  request(method: string, path: string, options: RequestOptions = {}): Promise<Reply> {
    const payload = options.json === undefined ? null : Buffer.from(JSON.stringify(options.json))
    const started = performance.now()
    return new Promise((resolve) => {
      const finish = (reply: Omit<Reply, 'ms'>) => resolve({ ...reply, ms: performance.now() - started })
      const failed = (error: Error) => finish({ status: 0, bytes: 0, body: NOTHING, error: error.message })
      const transport = this.origin.protocol === 'https:' ? https : http
      const request = transport.request(
        {
          hostname: this.origin.hostname,
          port: this.origin.port || undefined,
          method,
          path,
          agent: this.agent,
          headers: {
            Accept: 'application/json',
            'Accept-Encoding': 'identity',
            ...(options.cookie ? { Cookie: options.cookie } : {}),
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('error', failed)
          response.on('end', () => {
            const body = Buffer.concat(chunks)
            finish({ status: response.statusCode ?? 0, bytes: body.length, body })
          })
        },
      )
      request.setTimeout(options.timeoutMs ?? 120_000, () => request.destroy(new Error('нет ответа за отведённое время')))
      request.on('error', failed)
      if (payload) request.write(payload)
      request.end()
    })
  }

  close(): void {
    this.agent.destroy()
  }
}

/** The body of a reply as JSON; null when it is not (an empty answer, a page from a proxy). */
export function jsonOf<T = unknown>(reply: Pick<Reply, 'body'>): T | null {
  try {
    return JSON.parse(reply.body.toString('utf8')) as T
  } catch {
    return null
  }
}
