import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildApp } from './app'
import { ConfigSchema, loadConfig, productionProblems, telegramBot } from './config'

const app = buildApp(loadConfig({ NODE_ENV: 'test' }))

afterAll(() => app.close())

describe('server skeleton', () => {
  it('reports health', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/health' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok' })
  })

  it('marks every response as noindex, including 404s', async () => {
    for (const url of ['/api/health', '/robots.txt', '/no-such-page']) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive')
    }
  })

  it('sends browser security headers, without HSTS outside production', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/health' })
    expect(response.headers['content-security-policy']).toContain("script-src 'self'")
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['referrer-policy']).toBe('same-origin')
    expect(response.headers['x-frame-options']).toBe('DENY')
    expect(response.headers['strict-transport-security']).toBeUndefined()
  })

  it('lets the page load fonts and styles from itself only, nothing from Google', async () => {
    const policy = String((await app.inject({ method: 'GET', url: '/api/health' })).headers['content-security-policy'])
    expect(policy).toContain("font-src 'self';")
    expect(policy).toContain("style-src 'self' 'unsafe-inline';")
    expect(policy).not.toMatch(/google|gstatic/i)
  })

  it('adds HSTS in production', async () => {
    const prod = buildApp(loadConfig({ NODE_ENV: 'production', PUBLIC_URL: 'https://tasks.example.test' }))
    const response = await prod.inject({ method: 'GET', url: '/api/health' })
    expect(response.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains')
    expect(response.headers['content-security-policy']).toContain('wss://tasks.example.test')
    await prod.close()
  })

  it('disallows all crawlers in robots.txt', async () => {
    const response = await app.inject({ method: 'GET', url: '/robots.txt' })
    expect(response.body).toBe('User-agent: *\nDisallow: /\n')
  })

  it('sends the way back from a check page home without a session, whatever the query asks (no open redirect)', async () => {
    for (const url of ['/api/reopen', '/api/reopen?to=https://example.com', '/api/reopen?next=//example.com&redirect_uri=https://example.com']) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(302)
      expect(response.headers.location).toBe('/')
      expect(response.headers['cache-control']).toBe('no-store')
    }
  })
})

describe('serving the built web app', () => {
  const dist = mkdtempSync(join(tmpdir(), 'web-dist-'))
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>demo</title>')
  const web = buildApp(loadConfig({ NODE_ENV: 'test', WEB_DIST: dist }))

  afterAll(async () => {
    await web.close()
    rmSync(dist, { recursive: true, force: true })
  })

  it('serves index.html at / and for unknown non-API paths', async () => {
    for (const url of ['/', '/tasks/123']) {
      const response = await web.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(200)
      expect(response.body).toContain('<title>demo</title>')
      expect(response.headers['x-robots-tag']).toBe('noindex, nofollow, noarchive')
    }
  })

  it('keeps unknown API paths as JSON 404', async () => {
    const response = await web.inject({ method: 'GET', url: '/api/nope' })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ error: 'not_found' })
  })
})

describe('config', () => {
  it('rejects an invalid port', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(/Invalid environment/)
  })

  it('lists what a production server is missing', () => {
    expect(productionProblems(loadConfig({ NODE_ENV: 'test' }))).toEqual([])
    expect(productionProblems(loadConfig({ NODE_ENV: 'production', PUBLIC_URL: 'http://tasks.example.test' }))).toEqual([
      'DATABASE_URL is not set',
      'TOTP_ENCRYPTION_KEY is not set',
      'PUBLIC_URL must be the https address people open',
    ])
    const ready = { NODE_ENV: 'production', DATABASE_URL: 'postgres://tasks:secret@db:5432/tasks', TOTP_ENCRYPTION_KEY: 'a2V5', PUBLIC_URL: 'https://tasks.example.test' }
    expect(productionProblems(loadConfig(ready))).toEqual([])
    // S3 without its bucket and keys is refused at start, not at the first file upload.
    expect(productionProblems(loadConfig({ ...ready, FILE_STORAGE: 's3', S3_BUCKET: 'tasks' }))).toEqual([
      'FILE_STORAGE=s3 needs S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY',
    ])
    const s3 = { ...ready, FILE_STORAGE: 's3', S3_BUCKET: 'tasks', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' }
    expect(productionProblems(loadConfig(s3))).toEqual([])
  })

  it('documents every variable in .env.example', () => {
    const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
    // A line `NAME=` or `# NAME=` names a variable.
    const documented = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]))
    expect(Object.keys(ConfigSchema.shape).filter((name) => !documented.has(name))).toEqual([])
  })

  it('turns Telegram on only with both the token and the username; polling and tours are off unless 1', () => {
    const off = loadConfig({ NODE_ENV: 'test', TELEGRAM_BOT_TOKEN: '123:abc' })
    expect(telegramBot(off)).toBeNull()
    expect(off.TELEGRAM_API_URL).toBe('https://api.telegram.org')
    expect(off.TELEGRAM_POLLING).toBe(false)
    expect(off.HELP_TOURS).toBe(false)

    const on = loadConfig({
      NODE_ENV: 'test', TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_BOT_USERNAME: 'taskmanager_bot',
      TELEGRAM_API_URL: 'https://tg-proxy.example.com', TELEGRAM_POLLING: '1', HELP_TOURS: '1',
    })
    expect(telegramBot(on)).toEqual({ token: '123:abc', username: 'taskmanager_bot' })
    expect(on.TELEGRAM_API_URL).toBe('https://tg-proxy.example.com')
    expect(on.TELEGRAM_POLLING).toBe(true)
    expect(on.HELP_TOURS).toBe(true)
    expect(loadConfig({ NODE_ENV: 'test', TELEGRAM_POLLING: '0' }).TELEGRAM_POLLING).toBe(false)
  })

  it('takes an http(s) proxy for the bot and refuses SOCKS at start', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).TELEGRAM_PROXY_URL).toBeUndefined()
    expect(loadConfig({ NODE_ENV: 'test', TELEGRAM_PROXY_URL: 'http://127.0.0.1:10809' }).TELEGRAM_PROXY_URL).toBe('http://127.0.0.1:10809')
    expect(() => loadConfig({ NODE_ENV: 'test', TELEGRAM_PROXY_URL: 'socks5://127.0.0.1:10808' })).toThrow(/TELEGRAM_PROXY_URL must be an http/)
  })
})
