import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBotApi } from './fake-bot'
import { pushAgent } from '../push/lookup'
import {
  createBotApi,
  createTelegramLookup,
  escapeHtml,
  MESSAGE_LIMIT,
  proxyAgent,
  redact,
  splitMessage,
  telegramAgent,
  TelegramApiError,
} from './client'

const TOKEN = '123456:SECRET-token_abc'

/**
 * What the client asked node:https for. The fake refuses at once, so no request leaves the test; http is untouched.
 * `real` lets a request through to Node — only towards a local fake proxy.
 */
const https = vi.hoisted(() => ({ options: [] as Record<string, unknown>[], real: false }))
vi.mock('node:https', async (importOriginal) => {
  const { EventEmitter } = await import('node:events')
  const original = await importOriginal<typeof import('node:https')>()
  return {
    ...original,
    request: (url: unknown, options: Record<string, unknown>, ...rest: unknown[]) => {
      https.options.push(options)
      if (https.real) return (original.request as (...args: unknown[]) => unknown)(url, options, ...rest)
      const req = Object.assign(new EventEmitter(), { destroy() {} })
      return Object.assign(req, {
        end: () => queueMicrotask(() => req.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))),
      })
    },
  }
})

describe('text helpers', () => {
  it('escapes the characters the HTML mode reads as markup', () => {
    expect(escapeHtml('<b>"Тест" & co</b>')).toBe('&lt;b&gt;&quot;Тест&quot; &amp; co&lt;/b&gt;')
  })

  it('splits a long message at line ends into parts of at most 4096 characters, losing nothing', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `${i} ${'я'.repeat(60)}`)
    const text = lines.join('\n')
    const parts = splitMessage(text)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(MESSAGE_LIMIT)
    expect(parts.join('\n')).toBe(text)
    expect(splitMessage('short')).toEqual(['short'])
  })

  it('cuts a single huge line too, but not through an entity', () => {
    const line = `${'a'.repeat(MESSAGE_LIMIT - 2)}&amp;${'b'.repeat(10)}`
    const parts = splitMessage(line)
    expect(parts).toHaveLength(2)
    expect(parts[0]!.endsWith('&amp;')).toBe(false)
    expect(parts.join('')).toBe(line)
  })

  it('cuts the token out of anything that may be logged', () => {
    expect(redact(`getaddrinfo failed https://x/bot${TOKEN}/sendMessage`, TOKEN)).not.toContain('SECRET')
    expect(redact('POST /bot999:other-token/getUpdates', TOKEN)).toBe('POST /bot***/getUpdates')
  })
})

describe('Bot API client', () => {
  const bot = fakeBotApi()
  let baseUrl: string

  beforeAll(async () => {
    baseUrl = await bot.listen()
  })
  afterAll(() => bot.close())
  beforeEach(() => {
    bot.calls.length = 0
    bot.state.respond = null
  })

  it('goes to Telegram through the system DNS (a VPN carries it), not through the push agent', async () => {
    https.options.length = 0
    const error = await createBotApi({ token: TOKEN, baseUrl: 'https://api.telegram.org' })
      .sendMessage(7, 'x', { retry: false })
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 0, message: 'Telegram did not answer: ECONNREFUSED' })
    expect(https.options).toHaveLength(1)
    expect(https.options[0]!.agent).toBe(telegramAgent)
    expect(https.options[0]!.agent).not.toBe(pushAgent)
  })

  it('goes through TELEGRAM_PROXY_URL with a CONNECT tunnel when it is set', async () => {
    const seen: string[] = []
    const proxy = createNetServer((socket) => {
      socket.once('data', (chunk: Buffer) => {
        seen.push(chunk.toString('latin1').split('\r\n')[0]!)
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
      })
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    https.options.length = 0
    https.real = true
    try {
      const error = await createBotApi({ token: TOKEN, baseUrl: 'https://api.telegram.org', proxyUrl, timeoutMs: 5_000 })
        .sendMessage(7, 'x', { retry: false })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(TelegramApiError)
      expect(error).toMatchObject({ code: 0, message: 'Telegram did not answer: ERR_PROXY_TUNNEL' })
    } finally {
      https.real = false
      await new Promise((resolve) => proxy.close(resolve))
    }
    expect(seen).toEqual(['CONNECT api.telegram.org:443 HTTP/1.1'])
    expect(https.options[0]!.agent).toBe(proxyAgent(proxyUrl))
    expect(https.options[0]!.agent).not.toBe(telegramAgent)
  })

  it('dials a VPN stub on 127.x in its IPv4-mapped form and leaves other addresses alone', async () => {
    const system = (answer: { address: string; family: number }[]) =>
      ((_host: string, _options: unknown, callback: (error: null, addresses: typeof answer) => void) => callback(null, answer)) as never
    const resolve = (lookup: ReturnType<typeof createTelegramLookup>, all: boolean) =>
      new Promise<unknown>((done) =>
        lookup('api.telegram.org', { all }, (_error, address, family) => done(all ? address : { address, family })),
      )
    const stub = createTelegramLookup(system([{ address: '127.101.5.152', family: 4 }]))
    expect(await resolve(stub, true)).toEqual([{ address: '::ffff:127.101.5.152', family: 6 }])
    expect(await resolve(stub, false)).toEqual({ address: '::ffff:127.101.5.152', family: 6 })
    const real = createTelegramLookup(system([{ address: '149.154.167.220', family: 4 }, { address: '2001:67c:4e8::1', family: 6 }]))
    expect(await resolve(real, true)).toEqual([
      { address: '149.154.167.220', family: 4 },
      { address: '2001:67c:4e8::1', family: 6 },
    ])
  })

  it('talks only to the configured address, also behind a path prefix (a proxy abroad)', async () => {
    await createBotApi({ token: TOKEN, baseUrl }).sendMessage(7, 'привет')
    await createBotApi({ token: TOKEN, baseUrl: `${baseUrl}/relay/` }).getUpdates(5)
    expect(bot.calls.map((call) => call.path)).toEqual([`/bot${TOKEN}/sendMessage`, `/relay/bot${TOKEN}/getUpdates`])
    expect(bot.calls[0]!.body).toMatchObject({ chat_id: 7, text: 'привет', parse_mode: 'HTML' })
    expect(bot.calls[1]!.body).toMatchObject({ offset: 5, allowed_updates: ['message'] })
  })

  it('sends a long text as several messages', async () => {
    const text = Array.from({ length: 200 }, () => 'я'.repeat(90)).join('\n')
    await createBotApi({ token: TOKEN, baseUrl }).sendMessage(7, text)
    expect(bot.calls.length).toBeGreaterThan(1)
    for (const call of bot.calls) expect(call.body.text.length).toBeLessThanOrEqual(MESSAGE_LIMIT)
  })

  it('waits out a 429 for retry_after and then sends', async () => {
    const sleeps: number[] = []
    bot.state.respond = (_call, res) => {
      if (bot.calls.length === 1) {
        res.statusCode = 429
        return res.end(JSON.stringify({ ok: false, description: 'Too Many Requests: retry after 3', parameters: { retry_after: 3 } }))
      }
      res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }))
    }
    const api = createBotApi({ token: TOKEN, baseUrl, sleep: async (ms) => void sleeps.push(ms) })
    await api.sendMessage(7, 'x')
    expect(sleeps).toEqual([3000])
    expect(bot.calls).toHaveLength(2)
  })

  it('gives a 403 as a blocked chat and keeps the token out of the error', async () => {
    bot.state.respond = (_call, res) => {
      res.statusCode = 403
      res.end(JSON.stringify({ ok: false, description: `Forbidden: bot was blocked by the user /bot${TOKEN}/` }))
    }
    const error = await createBotApi({ token: TOKEN, baseUrl }).sendMessage(7, 'x').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TelegramApiError)
    expect((error as TelegramApiError).blocked).toBe(true)
    expect(String((error as Error).message)).not.toContain('SECRET')
  })

  it('times out a silent Telegram and a refused connection as transient failures without the token', async () => {
    bot.state.respond = () => {}
    const slow = await createBotApi({ token: TOKEN, baseUrl, timeoutMs: 150 }).sendMessage(7, 'x').catch((e: unknown) => e)
    expect(slow).toMatchObject({ code: 0, transient: true })
    const refused = await createBotApi({ token: TOKEN, baseUrl: 'http://127.0.0.1:1' }).sendMessage(7, 'x').catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 0, transient: true })
    for (const error of [slow, refused]) expect(String((error as Error).message)).not.toContain('SECRET')
  })

  it('does not believe a wrong answer', async () => {
    const api = createBotApi({ token: TOKEN, baseUrl })
    bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result: true }))
    expect(await api.sendMessage(7, 'x').catch((e: unknown) => e)).toMatchObject({ code: 502 })
    for (const result of [{}, [{ update_id: -1 }], [{ update_id: 1.5 }], [{ update_id: 3, message: { chat: { id: 'a', type: 'private' } } }], [{ update_id: 2 }]]) {
      bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result }))
      expect(await api.getUpdates(10).catch((e: unknown) => e), JSON.stringify(result)).toMatchObject({ code: 502 })
    }
    bot.state.respond = (_call, res) => res.end(JSON.stringify({ ok: true, result: [{ update_id: 50_000_000 }] }))
    expect(await api.getUpdates(10).catch((e: unknown) => e)).toMatchObject({ code: 502 })
    expect(await api.getUpdates(0)).toHaveLength(1)
  })

  it('does not wait out a 429 when told not to, and stops waiting when closed', async () => {
    bot.state.respond = (_call, res) => {
      res.statusCode = 429
      res.end(JSON.stringify({ ok: false, parameters: { retry_after: 5 } }))
    }
    expect(await createBotApi({ token: TOKEN, baseUrl }).sendMessage(7, 'x', { retry: false }).catch((e: unknown) => e)).toMatchObject({ code: 429 })
    const stop = new AbortController()
    const waiting = createBotApi({ token: TOKEN, baseUrl, signal: stop.signal }).sendMessage(7, 'x').catch((e: unknown) => e)
    await new Promise((resolve) => setTimeout(resolve, 200))
    stop.abort()
    expect(await waiting).toBeInstanceOf(Error)
    expect(bot.calls).toHaveLength(2)
  })

  it('a 400 is not worth repeating, a 500 is', async () => {
    for (const [status, transient] of [[400, false], [500, true]] as const) {
      bot.state.respond = (_call, res) => {
        res.statusCode = status
        res.end(JSON.stringify({ ok: false, description: 'x' }))
      }
      expect(await createBotApi({ token: TOKEN, baseUrl }).sendMessage(7, 'x').catch((e: unknown) => e)).toMatchObject({ code: status, transient })
    }
  })
})
