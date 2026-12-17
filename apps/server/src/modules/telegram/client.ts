import dns, { type LookupAddress, type LookupAllOptions } from 'node:dns'
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { z } from 'zod'

/** Telegram's limit for one message, in characters of the text after the markup is parsed. */
export const MESSAGE_LIMIT = 4096
const REQUEST_TIMEOUT_MS = 10_000
/** getUpdates waits this long on Telegram's side for news; the request itself gets a margin on top. */
const POLL_SECONDS = 25
const RESPONSE_MAX_BYTES = 2_000_000
/** A 429 asks to wait; a longer wait than this is not worth holding a delivery run for, the next tick retries. */
const MAX_RETRY_WAIT_S = 20
const RETRIES_ON_429 = 2

/** &, <, > and " are the characters the HTML mode treats as markup. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Cuts a message into parts of at most `limit` characters, at line ends when it can. A cut never lands inside
 * an entity like `&amp;`. Lines are whole tags, so a part keeps its markup balanced.
 */
export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
  const parts: string[] = []
  let current = ''
  const flush = () => {
    if (current) parts.push(current)
    current = ''
  }
  for (const line of text.split('\n')) {
    let rest = line
    while (rest.length > limit) {
      flush()
      let cut = limit
      const amp = rest.lastIndexOf('&', cut - 1)
      if (amp > 0 && rest.indexOf(';', amp) >= cut) cut = amp
      parts.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }
    if (current && current.length + 1 + rest.length > limit) flush()
    current = current ? `${current}\n${rest}` : rest
  }
  flush()
  return parts
}

/** An answer of the Bot API with ok=false, or a transport failure (code 0: no answer, timeout). Messages never carry the token. */
export class TelegramApiError extends Error {
  constructor(
    /** The HTTP status Telegram answered with; 0 when there was no answer. */
    readonly code: number,
    message: string,
    /** Seconds Telegram asks to wait (429). */
    readonly retryAfter?: number,
  ) {
    super(message)
    this.name = 'TelegramApiError'
  }
  /** The chat is closed to the bot (blocked it, left): the link is dead. */
  get blocked(): boolean {
    return this.code === 403
  }
  /** Worth another try later: no answer, 5xx, 429. Other 4xx will not change by waiting. */
  get transient(): boolean {
    return this.code === 0 || this.code === 429 || this.code >= 500
  }
}

/** Removes the bot token (it sits inside the URL) from anything that may reach a log or an answer. */
export function redact(text: string, token: string): string {
  return text.split(token).join('***').replace(/\/bot[^/\s"']+\//g, '/bot***/')
}

/** What is taken from an update; anything else in Telegram's answer is dropped, and a wrong shape is an error. */
const UpdatesSchema = z.array(
  z.object({
    update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    message: z
      .object({
        text: z.string().max(MESSAGE_LIMIT).optional(),
        chat: z.object({ id: z.number().int().refine(Number.isSafeInteger), type: z.string().max(32) }),
      })
      .optional(),
  }),
)
export type TelegramUpdate = z.infer<typeof UpdatesSchema>[number]

const SentSchema = z.object({ message_id: z.number().int() })

/** getUpdates asks for this many at a time. */
const UPDATES_LIMIT = 100
/** An update id further ahead of the offset than this is not believed. */
const MAX_OFFSET_JUMP = 1_000_000

export interface SendOptions {
  /** false: a 429 is not waited out (a reply to a stranger is not worth holding the poll for). */
  retry?: boolean
}

export interface BotApi {
  getUpdates(offset: number, signal?: AbortSignal): Promise<TelegramUpdate[]>
  /** Sends HTML text, cut into parts when it is too long. Throws TelegramApiError. */
  sendMessage(chatId: number, html: string, options?: SendOptions): Promise<void>
}

interface BotApiOptions {
  token: string
  /** TELEGRAM_API_URL: the only address the server talks to. */
  baseUrl: string
  /** TELEGRAM_PROXY_URL: an http(s) proxy the https requests go through (CONNECT); without it, telegramAgent. */
  proxyUrl?: string
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
  /** Stops waiting (429) and cancels requests when the server shuts down. */
  signal?: AbortSignal
}

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => (clearTimeout(timer), reject(new Error('aborted'))), { once: true })
  })

/** Plain http is for a proxy on this machine and for tests; everything else must be https. Null when the address is fine. */
export function checkApiUrl(baseUrl: string, nodeEnv: string): string | null {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return 'TELEGRAM_API_URL is not a URL'
  }
  if (url.protocol === 'https:') return null
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  return url.protocol === 'http:' && (local || nodeEnv === 'test') ? null : 'TELEGRAM_API_URL must be https (http only for localhost)'
}

type SystemLookup = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

/**
 * The system lookup, except that a stub address on 127.x is dialled in its IPv4-mapped IPv6 form.
 * A VPN with "fake IP" DNS (Happ on the stand: api.telegram.org → 127.101.x.x) carries the connection itself and
 * answers only the retried SYN; on Windows libuv sends a single SYN to any 127.x address (a shortcut for closed
 * local ports), so the plain stub fails with ETIMEDOUT in half a second. The mapped form is retried like any address.
 * Other answers, as on the production server, pass as they are.
 */
export function createTelegramLookup(systemLookup: SystemLookup = dns.lookup): LookupFunction {
  return (hostname, options, callback) => {
    systemLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, [])
      const dialled = addresses.map((entry) =>
        entry.family === 4 && entry.address.startsWith('127.') ? { address: `::ffff:${entry.address}`, family: 6 } : entry,
      )
      if (options.all) callback(null, dialled)
      else callback(null, dialled[0]!.address, dialled[0]!.family)
    })
  }
}

/**
 * Without TELEGRAM_PROXY_URL Telegram goes the system's way: through the VPN's tunnel, or through the proxy in
 * TELEGRAM_API_URL on the production server. Not the push agent: it swaps a stub for the real address, and
 * Telegram's is blocked in Russia. On the stand on 30.10 Happ's tunnel stopped carrying the server's traffic while
 * its local proxy kept working, so the stand sets TELEGRAM_PROXY_URL and goes through proxyAgent.
 */
export const telegramAgent = new HttpsAgent({ keepAlive: true, lookup: createTelegramLookup() })

const proxyAgents = new Map<string, HttpsAgent>()

/** One agent per proxy address: Node's own proxy support opens a CONNECT tunnel to Telegram through it. */
export function proxyAgent(proxyUrl: string): HttpsAgent {
  let agent = proxyAgents.get(proxyUrl)
  if (!agent) {
    agent = new HttpsAgent({ keepAlive: true, proxyEnv: { HTTPS_PROXY: proxyUrl } })
    proxyAgents.set(proxyUrl, agent)
  }
  return agent
}

/** One POST with a deadline; resolves with the status and the body, rejects with a message without the URL. */
function post(url: URL, body: string, agent: HttpsAgent, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:'
    const deadline = AbortSignal.timeout(timeoutMs)
    const req = (secure ? httpsRequest : httpRequest)(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        ...(secure ? { agent } : {}),
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > RESPONSE_MAX_BYTES) return req.destroy(new Error('response too large'))
          chunks.push(chunk)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

/** The Bot API client: only getUpdates and sendMessage, one POST per call, a timeout on each. */
export function createBotApi({ token, baseUrl, proxyUrl, sleep, timeoutMs = REQUEST_TIMEOUT_MS, signal: stopSignal }: BotApiOptions): BotApi {
  const wait = sleep ?? ((ms: number) => pause(ms, stopSignal))
  const root = baseUrl.replace(/\/+$/, '')
  const agent = proxyUrl ? proxyAgent(proxyUrl) : telegramAgent

  async function call<T>(method: string, params: Record<string, unknown>, deadlineMs: number, signal?: AbortSignal): Promise<T> {
    let response: { status: number; text: string }
    try {
      response = await post(new URL(`${root}/bot${token}/${method}`), JSON.stringify(params), agent, deadlineMs, signal && stopSignal ? AbortSignal.any([signal, stopSignal]) : (signal ?? stopSignal))
    } catch (error) {
      if (signal?.aborted || stopSignal?.aborted) throw error
      // Node's messages carry the address and the code (ECONNREFUSED), never the path; the token is cut anyway.
      const reason = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.name) : 'error'
      throw new TelegramApiError(0, redact(`Telegram did not answer: ${reason}`, token))
    }
    let body: { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } = {}
    try {
      body = JSON.parse(response.text)
    } catch {
      // Not JSON (a proxy's error page): the status below decides.
    }
    if (response.status === 200 && body.ok === true) return body.result as T
    // Telegram's own description stays off the error, so no log can carry it.
    throw new TelegramApiError(response.status || 0, `Telegram answered ${response.status}`, body.parameters?.retry_after)
  }

  /** A 429 is waited out (Telegram says for how long) a couple of times, then it is the caller's to retry later. */
  async function withRetry<T>(run: () => Promise<T>, retry: boolean): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run()
      } catch (error) {
        if (!retry || !(error instanceof TelegramApiError) || error.code !== 429 || attempt >= RETRIES_ON_429) throw error
        const seconds = Math.min(error.retryAfter ?? 1, MAX_RETRY_WAIT_S)
        await wait(seconds * 1000)
      }
    }
  }

  return {
    async getUpdates(offset, signal) {
      const raw = await call<unknown>(
        'getUpdates',
        { offset, limit: UPDATES_LIMIT, timeout: POLL_SECONDS, allowed_updates: ['message'] },
        (POLL_SECONDS + 10) * 1000,
        signal,
      )
      // A wrong answer is a failed poll, never «nothing new» and never a moved offset.
      const bad = (reason: string) => new TelegramApiError(502, `Telegram sent a wrong getUpdates answer: ${reason}`)
      const parsed = UpdatesSchema.safeParse(raw)
      if (!parsed.success) throw bad('shape')
      for (const update of parsed.data) {
        if (update.update_id < offset || (offset > 0 && update.update_id - offset > MAX_OFFSET_JUMP)) throw bad('update_id')
      }
      return parsed.data
    },
    async sendMessage(chatId, html, { retry = true }: SendOptions = {}) {
      for (const part of splitMessage(html)) {
        const sent = await withRetry(
          () => call<unknown>('sendMessage', { chat_id: chatId, text: part, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }, timeoutMs),
          retry,
        )
        // Taken means Telegram gave the message an id.
        if (!SentSchema.safeParse(sent).success) throw new TelegramApiError(502, 'Telegram sent a wrong sendMessage answer')
      }
    },
  }
}
