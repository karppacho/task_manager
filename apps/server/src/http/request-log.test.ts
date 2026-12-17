import { randomBytes } from 'node:crypto'
import fsModule, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moscowParts } from '@task-manager/shared/model'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app'
import { encryptSecret, generateTotpSecret, parseEncryptionKey } from '../auth'
import { loadConfig } from '../config'
import { users } from '../db/schema'
import { createPasswordLink } from '../modules/auth/password-link'
import { createUserWithInvite } from '../modules/auth/service'
import { createTestDb, TEST_DATABASE_URL, type TestDb } from '../test/test-db'
import { apiError } from './errors'
import { DailyLogFile, LOG_KEEP_DAYS, logFileName } from './log-file'
import { logMethod, SLOW_REQUEST_MS, STRAY_WEBSOCKET } from './request-log'

// Words that must never reach the log. Each stands for a secret that travels with a request: the token of a link in the path, a code in
// the query, the session cookie, a bearer token, a password in the body.
const SECRETS = {
  token: 'LINK-TOKEN-8f3a91c2',
  query: 'QUERY-CODE-77d1',
  cookie: 'SESSION-COOKIE-5be0',
  bearer: 'BEARER-TOKEN-c41f',
  password: 'BODY-PASSWORD-92aa',
}

/** A stream for buildApp's `logStream`: the lines the app writes. */
function capture() {
  const lines: string[] = []
  return {
    lines,
    stream: { write: (line: string) => void lines.push(line) },
    parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    /** Nothing a request carried is in any line. */
    expectNoSecrets: () => {
      for (const secret of Object.values(SECRETS)) expect(lines.join(''), secret).not.toContain(secret)
    },
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('what the server writes about requests', () => {
  const apps: FastifyInstance[] = []
  function appWith(log: ReturnType<typeof capture>, setup: (app: FastifyInstance) => void = () => {}, env: NodeJS.ProcessEnv = { NODE_ENV: 'test' }) {
    const app = buildApp(loadConfig(env), { logStream: log.stream })
    setup(app)
    apps.push(app)
    return app
  }
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()))
  })

  /** The one request all the cases below send: every secret in a place it can travel. */
  const send = (app: FastifyInstance, route: string) =>
    app.inject({
      method: 'POST',
      url: `${route.replace(':token', SECRETS.token)}?code=${SECRETS.query}`,
      headers: { authorization: `Bearer ${SECRETS.bearer}`, 'content-type': 'application/json' },
      cookies: { tm_session: SECRETS.cookie },
      payload: { password: SECRETS.password },
    })

  it('writes what query failed, not the values it carried (a password hash, the text of a message)', async () => {
    const log = capture()
    const app = appWith(log, (app) =>
      app.post('/api/users/:id/fail', async () => {
        const values = ['$argon2id$v=19$HASH-OF-A-PASSWORD-e41c', 'Текст сообщения 9b2d']
        throw new DrizzleQueryError('update "users" set "password_hash" = $1, "note" = $2', values, new Error('connection terminated'))
      }),
    )
    await app.ready()
    expect((await app.inject({ method: 'POST', url: '/api/users/1/fail' })).statusCode).toBe(500)
    const text = log.lines.join('')
    expect(text).toContain('Failed query: update \\"users\\" set \\"password_hash\\" = $1')
    expect(text).toContain('connection terminated')
    for (const value of ['HASH-OF-A-PASSWORD-e41c', 'Текст сообщения 9b2d', 'params']) expect(text, value).not.toContain(value)
  })

  it('drops the address from the websocket plugin’s line about a stray socket (review R1)', () => {
    const lines: unknown[][] = []
    logMethod.call(null, [{ path: `/api/invites/${SECRETS.token}?code=${SECRETS.query}`, reqId: 'req-9' }, STRAY_WEBSOCKET], (...args) => void lines.push(args))
    expect(lines).toEqual([[{ reqId: 'req-9' }, STRAY_WEBSOCKET]])
    // Any other line keeps its fields.
    logMethod.call(null, [{ path: '/srv/files' }, 'something else'], (...args) => void lines.push(args))
    expect(lines[1]).toEqual([{ path: '/srv/files' }, 'something else'])
  })

  it('is silent about ordinary requests, found or not, with or without a query', async () => {
    const log = capture()
    const app = appWith(log)
    await app.ready()
    for (const url of ['/api/health', '/robots.txt', '/api/reopen?to=https://example.com', `/api/nowhere/${SECRETS.token}?code=${SECRETS.query}`]) {
      await app.inject({ method: 'GET', url, cookies: { tm_session: SECRETS.cookie } })
    }
    expect(log.lines).toEqual([])
  })

  it('is silent about answers 4xx: refused, gone, forbidden', async () => {
    const log = capture()
    const app = appWith(log, (instance) => {
      instance.post('/api/invites/:token/accept', async () => {
        throw apiError(410, 'invite_invalid')
      })
      instance.post('/api/x/:token', async () => {
        throw apiError(403, 'forbidden')
      })
    })
    await app.ready()
    expect((await send(app, '/api/invites/:token/accept')).statusCode).toBe(410)
    expect((await send(app, '/api/x/:token')).statusCode).toBe(403)
    expect(log.lines).toEqual([])
  })

  it('writes an answer 5xx as a line with the method, the declared route, the status and the time, and not one secret of the request', async () => {
    const log = capture()
    const app = appWith(log, (instance) => {
      instance.post('/api/invites/:token/accept', async () => {
        throw new Error('the database is down')
      })
    })
    await app.ready()
    expect((await send(app, '/api/invites/:token/accept')).statusCode).toBe(500)

    const failed = log.parsed().filter((line) => line.msg === 'request failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ level: 50, method: 'POST', route: '/api/invites/:token/accept', statusCode: 500 })
    expect(failed[0]!.responseTime).toEqual(expect.any(Number))
    expect(Object.keys(failed[0]!).sort()).toEqual(['level', 'method', 'msg', 'pid', 'hostname', 'reqId', 'responseTime', 'route', 'statusCode', 'time'].sort())
    // The error itself is told by the app's error handler, under the same reqId, so the two lines belong together.
    const error = log.parsed().find((line) => line.reqId === failed[0]!.reqId && line.err)
    expect(error).toMatchObject({ level: 50, err: { message: 'the database is down' } })
    log.expectNoSecrets()
  })

  it('writes a request slower than the threshold, and says nothing of what it carried', async () => {
    const log = capture()
    const app = appWith(log, (instance) => {
      instance.post('/api/auth/password/:token', async () => {
        await sleep(SLOW_REQUEST_MS + 150)
        return { ok: true }
      })
    })
    await app.ready()
    expect((await send(app, '/api/auth/password/:token')).statusCode).toBe(200)

    expect(log.parsed()).toEqual([
      expect.objectContaining({ level: 40, msg: 'slow request', method: 'POST', route: '/api/auth/password/:token', statusCode: 200 }),
    ])
    expect(log.parsed()[0]!.responseTime).toBeGreaterThanOrEqual(SLOW_REQUEST_MS)
    log.expectNoSecrets()
  })

  it('gives a request that no route matched no route at all, rather than its address', async () => {
    const log = capture()
    const app = appWith(log, (instance) => {
      // A not-found handler that fails, so that such a request gets a line.
      instance.setNotFoundHandler(async (_request, reply) => reply.code(500).send({ error: 'internal' }))
    })
    await app.ready()
    await send(app, '/api/invites/:token/nowhere')
    const failed = log.parsed().find((line) => line.msg === 'request failed')
    expect(failed).toMatchObject({ method: 'POST', statusCode: 500 })
    expect(failed).not.toHaveProperty('route')
    expect(failed).not.toHaveProperty('url')
    log.expectNoSecrets()
  })

  it('gives anything that logs a whole request the route, not the address, the address of the client or the headers', async () => {
    const log = capture()
    const app = appWith(log, (instance) => {
      instance.post('/api/auth/password/:token', async (request) => {
        request.log.warn({ req: request }, 'a whole request')
        return {}
      })
    })
    await app.ready()
    await send(app, '/api/auth/password/:token')
    expect(log.parsed()).toEqual([expect.objectContaining({ msg: 'a whole request', req: { method: 'POST', route: '/api/auth/password/:token' } })])
    log.expectNoSecrets()
  })

  it('writes every request in development (a line each, route and time), still without the address', async () => {
    const log = capture()
    const app = appWith(log, () => {}, { NODE_ENV: 'development' })
    await app.ready()
    log.lines.length = 0
    await app.inject({ method: 'GET', url: `/api/health?code=${SECRETS.query}`, cookies: { tm_session: SECRETS.cookie } })
    expect(log.parsed()).toEqual([expect.objectContaining({ level: 30, msg: 'request completed', method: 'GET', route: '/api/health', statusCode: 200 })])
    log.expectNoSecrets()
  })

  it('is silent about requests in production too, apart from failures and slow ones', async () => {
    const log = capture()
    const app = appWith(log, () => {}, { NODE_ENV: 'production', PUBLIC_URL: 'https://tasks.example.test' })
    await app.ready()
    await app.inject({ method: 'GET', url: '/api/health' })
    await app.inject({ method: 'GET', url: `/api/nowhere/${SECRETS.token}` })
    expect(log.lines).toEqual([])
  })
})

describe('the log as a file a day', () => {
  let dir: string
  let file: DailyLogFile | undefined
  const stderr = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'daily-log-'))
  })
  afterEach(async () => {
    await file?.close()
    file = undefined
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  const read = (day: string) => readFileSync(join(dir, logFileName(day)), 'utf8')
  const touch = (name: string) => writeFileSync(join(dir, name), 'old\n')

  it('writes to the file of the day by Moscow time and moves to the next file at Moscow midnight', () => {
    let clock = new Date('2026-11-03T20:59:59Z') // 23:59:59 in Moscow
    file = new DailyLogFile(dir, () => clock)
    file.write('late\n')
    clock = new Date('2026-11-03T21:00:00Z') // the 4th, 00:00 in Moscow
    file.write('after midnight\n')
    clock = new Date('2026-11-04T08:00:00Z')
    file.write('morning\n')

    expect(readdirSync(dir).sort()).toEqual(['server-2026-11-03.log', 'server-2026-11-04.log'])
    expect(read('2026-11-03')).toBe('late\n')
    expect(read('2026-11-04')).toBe('after midnight\nmorning\n')
  })

  it('creates its folder, and only the file of a day with something to say', () => {
    const logs = join(dir, 'a', 'logs')
    let clock = new Date('2026-11-03T09:00:00Z')
    file = new DailyLogFile(logs, () => clock)
    file.write('one\n')
    // Two quiet days make no files in between.
    clock = new Date('2026-11-06T09:00:00Z')
    file.write('four\n')
    expect(readdirSync(logs).sort()).toEqual(['server-2026-11-03.log', 'server-2026-11-06.log'])
  })

  it(`deletes the files older than ${LOG_KEEP_DAYS} days when it starts and at every switch, and leaves the other files alone`, () => {
    for (const name of [
      'server-2026-09-01.log', // long gone
      'server-2026-10-19.log', // 15 days before the 3rd
      'server-2026-10-20.log', // exactly 14 days: stays
      'server-2026-10-21.log',
      'server-2026-10-30.log',
      'server.log', // the file of the old log
      'server-2026-10-19.log.bak',
      'notes.txt',
    ]) {
      touch(name)
    }
    let clock = new Date('2026-11-03T09:00:00Z')
    file = new DailyLogFile(dir, () => clock)
    expect(readdirSync(dir).sort()).toEqual([
      'notes.txt',
      'server-2026-10-19.log.bak',
      'server-2026-10-20.log',
      'server-2026-10-21.log',
      'server-2026-10-30.log',
      'server-2026-11-03.log',
      'server.log',
    ])

    clock = new Date('2026-11-04T09:00:00Z')
    file.write('next day\n')
    expect(existsSync(join(dir, 'server-2026-10-20.log'))).toBe(false)
    expect(readdirSync(dir).sort()).toEqual([
      'notes.txt',
      'server-2026-10-19.log.bak',
      'server-2026-10-21.log',
      'server-2026-10-30.log',
      'server-2026-11-03.log',
      'server-2026-11-04.log',
      'server.log',
    ])

    clock = new Date('2026-11-30T09:00:00Z')
    file.write('a month on\n')
    expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'server-2026-10-19.log.bak', 'server-2026-11-30.log', 'server.log'])
  })

  it('goes on writing to the open file when the file of the new day cannot be opened, and neither throws nor falls over', async () => {
    const reported = stderr()
    let clock = new Date('2026-11-03T09:00:00Z')
    file = new DailyLogFile(dir, () => clock)
    file.write('one\n')
    // The folder refuses the file of the 4th (permissions, a full disk, a file where the folder was).
    const open = fsModule.openSync
    vi.spyOn(fsModule, 'openSync').mockImplementation(((path: string, ...rest: unknown[]) => {
      if (String(path).endsWith(logFileName('2026-11-04'))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      return (open as (...args: unknown[]) => number)(path, ...rest)
    }) as typeof fsModule.openSync)
    clock = new Date('2026-11-04T09:00:00Z')
    expect(() => file!.write('two\n')).not.toThrow()
    expect(() => file!.write('three\n')).not.toThrow()
    // The opening reports its failure a tick later; it must reach stderr and not the process as an uncaught error.
    await sleep(20)
    expect(read('2026-11-03')).toBe('one\ntwo\nthree\n')
    expect(reported.mock.calls.map(([text]) => String(text)).join('')).toContain('server-2026-11-04.log')
    expect(existsSync(join(dir, logFileName('2026-11-04')))).toBe(false)
  })

  it('drops the lines after close without a word', async () => {
    file = new DailyLogFile(dir, () => new Date('2026-11-03T09:00:00Z'))
    file.write('kept\n')
    await file.close()
    expect(() => file!.write('dropped\n')).not.toThrow()
    await file.close()
    expect(read('2026-11-03')).toBe('kept\n')
  })

  it('is what production writes: the same lines to stdout and to the file of the day, which closes with the app', async () => {
    // Stdout is the file descriptor 1; what goes there is caught, not printed.
    const toStdout: string[] = []
    const writeSync = fsModule.writeSync as (...args: unknown[]) => number
    vi.spyOn(fsModule, 'writeSync').mockImplementation(((fd: number, data: string | Uint8Array, ...rest: unknown[]) => {
      if (fd !== 1) return writeSync(fd, data, ...rest)
      toStdout.push(String(data))
      return Buffer.byteLength(data)
    }) as typeof fsModule.writeSync)

    const logs = join(dir, 'logs')
    const today = moscowParts(new Date()).date
    const app = buildApp(loadConfig({ NODE_ENV: 'production', PUBLIC_URL: 'https://tasks.example.test' }), { logDir: logs })
    app.get('/api/boom/:token', async () => {
      throw new Error('boom')
    })
    await app.ready()
    expect((await app.inject({ method: 'GET', url: `/api/boom/${SECRETS.token}?code=${SECRETS.query}` })).statusCode).toBe(500)
    await app.close()

    expect(readdirSync(logs)).toEqual([logFileName(today)])
    const written = readFileSync(join(logs, logFileName(today)), 'utf8')
    expect(toStdout.join('')).toBe(written)
    const lines = written.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.map((line) => line.msg)).toEqual(['boom', 'request failed', 'server minute'])
    expect(lines[1]).toMatchObject({ route: '/api/boom/:token', statusCode: 500 })
    expect(written).not.toContain(SECRETS.token)
    expect(written).not.toContain(SECRETS.query)
  })
})

// The routes that really carry a token in the address, on a real database: the invitation, the link of «Новый пароль», the OAuth server.
describe.skipIf(!TEST_DATABASE_URL)('the log and the routes with a token in the address (real Postgres)', { timeout: 60_000 }, () => {
  const KEY = randomBytes(32).toString('base64')
  const PUBLIC_URL = 'http://localhost:5173'
  const log = capture()
  let testDb: TestDb
  let app: FastifyInstance
  let inviteToken: string
  let passwordToken: string

  beforeAll(async () => {
    testDb = await createTestDb()
    app = buildApp(loadConfig({ NODE_ENV: 'test', TOTP_ENCRYPTION_KEY: KEY, PUBLIC_URL }), { db: testDb.db, logStream: log.stream })
    await app.ready()
    const invited = await createUserWithInvite(testDb.db, { login: 'newbie', firstName: 'Нина', lastName: 'Новая' }, { createdBy: null, publicUrl: PUBLIC_URL })
    inviteToken = invited.inviteUrl.slice(`${PUBLIC_URL}/invite/`.length)
    const [veteran] = await testDb.db
      .insert(users)
      .values({
        login: 'veteran',
        firstName: 'Влад',
        lastName: 'Старый',
        passwordHash: 'x',
        totpEnabled: true,
        totpSecretEnc: encryptSecret(generateTotpSecret(), parseEncryptionKey(KEY)),
      })
      .returning()
    const link = await createPasswordLink(testDb.db, veteran!.id, { createdBy: null, publicUrl: PUBLIC_URL })
    passwordToken = link.inviteUrl.slice(`${PUBLIC_URL}/password/`.length)
    log.lines.length = 0
  }, 60_000)

  afterAll(async () => {
    await app?.close()
    await testDb?.drop()
  })

  beforeEach(() => {
    log.lines.length = 0
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const headers = { authorization: `Bearer ${SECRETS.bearer}`, 'content-type': 'application/json' }
  const routes = () => [
    { template: '/api/invites/:token', token: inviteToken, method: 'GET' as const },
    { template: '/api/invites/:token/accept', token: inviteToken, method: 'POST' as const },
    { template: '/api/auth/password/:token', token: passwordToken, method: 'GET' as const },
    { template: '/api/auth/password/:token', token: passwordToken, method: 'POST' as const },
  ]
  /** The link as a browser would send it, with a query, a cookie and a bearer token riding along. */
  const call = (method: 'GET' | 'POST', template: string, token: string, cookies: Record<string, string> = { tm_session: SECRETS.cookie }) =>
    app.inject({
      method,
      url: `${template.replace(':token', token)}?code=${SECRETS.query}`,
      headers,
      cookies,
      ...(method === 'POST' ? { payload: { password: SECRETS.password, code: '123456', jobTitle: 'Сотрудник' } } : {}),
    })
  const noSecrets = (token: string) => {
    for (const secret of [token, ...Object.values(SECRETS)]) expect(log.lines.join(''), secret).not.toContain(secret)
  }

  it('says nothing when the link works, is wrong, or is refused for its content', async () => {
    expect((await call('GET', '/api/invites/:token', inviteToken)).statusCode).toBe(200)
    expect((await call('GET', '/api/auth/password/:token', passwordToken)).statusCode).toBe(200)
    // Wrong token, and a body the route refuses.
    expect((await call('GET', '/api/invites/:token', 'a-token-nobody-issued')).statusCode).toBe(410)
    expect((await call('GET', '/api/auth/password/:token', 'a-token-nobody-issued')).statusCode).toBe(410)
    expect((await call('POST', '/api/invites/:token/accept', inviteToken)).statusCode).toBe(400)
    expect((await call('POST', '/api/auth/password/:token', passwordToken)).statusCode).toBe(400)
    expect(log.lines).toEqual([])
  })

  it('names the template, never the token, when a request to such a route fails: the database fails under it', async () => {
    vi.spyOn(testDb.db, 'select').mockImplementation(() => {
      throw new Error('connection terminated')
    })
    // With the session cookie the lookup of the session fails first; without it the route's own query does.
    const sessions: Record<string, string>[] = [{ tm_session: SECRETS.cookie }, {}]
    for (const cookies of sessions) {
      for (const { template, token, method } of routes()) {
        log.lines.length = 0
        const label = `${method} ${template} ${Object.keys(cookies).length > 0 ? 'with a session' : 'without'}`
        expect((await call(method, template, token, cookies)).statusCode, label).toBe(500)
        expect(log.parsed().filter((line) => line.msg === 'request failed'), label).toEqual([expect.objectContaining({ method, route: template, statusCode: 500 })])
        noSecrets(token)
      }
    }
  })

  it('writes an OAuth refusal with the route and the fixed reason, not the query or the body that came with it', async () => {
    const cookies = { tm_session: SECRETS.cookie }
    const authorize = await app.inject({
      method: 'GET',
      url: `/api/oauth/authorize?client_id=unknown-client&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&state=${SECRETS.query}&code_challenge=${SECRETS.token.padEnd(50, 'x')}`,
      headers,
      cookies,
    })
    expect(authorize.statusCode).toBe(400)
    const exchange = await app.inject({
      method: 'POST',
      url: '/token',
      headers,
      cookies,
      payload: {
        grant_type: 'authorization_code',
        client_id: 'unknown-client',
        code: SECRETS.token,
        code_verifier: SECRETS.password.padEnd(50, 'x'),
        redirect_uri: `https://evil.example/cb?${SECRETS.query}`,
      },
    })
    expect(exchange.statusCode).toBe(401)

    const oauth = (path: string) => ({ path, error: 'invalid_client', description: 'Неизвестный client_id', clientId: 'unknown-client' })
    expect(log.parsed()).toEqual([
      expect.objectContaining({ level: 40, msg: 'oauth refusal', oauth: oauth('/api/oauth/authorize') }),
      expect.objectContaining({ level: 40, msg: 'oauth refusal', oauth: oauth('/token') }),
    ])
    noSecrets(SECRETS.token)
  })
})
