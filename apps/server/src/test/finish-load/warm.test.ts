import path from 'node:path'
import os from 'node:os'
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { runWarm, saveWarmDiagnostic, type WarmDiagnostic } from './warm'

const SECRET = 'private-body-cookie-url-sentinel'

function fixture(requestMs = 0, response = (_index: number) => ({ status: 200, body: Buffer.from('{}') })) {
  let clock = 0
  let index = 0
  const diagnostics: WarmDiagnostic[] = []
  const api = {
    request: vi.fn(async (_method: 'GET', _endpoint: string, _options: { cookie: string; timeoutMs: number }) => {
      clock += requestMs
      return response(++index)
    }),
    close: vi.fn(),
  }
  const sleep = vi.fn(async (ms: number) => { clock += ms })
  const options = {
    api, cookieOf: (login: string) => `${SECRET}-${login}`, now: () => clock, sleep,
    writeDiagnostic: vi.fn(async (value: WarmDiagnostic) => { diagnostics.push(structuredClone(value)) }),
  }
  return { api, options, diagnostics, advance: (ms: number) => { clock += ms } }
}

describe('fixed 150-request warmup with a monotonic 25..30 second window', () => {
  it('runs the same ordered requests and waits to the 25-second minimum when responses are fast', async () => {
    const f = fixture()
    await expect(runWarm(f.options)).resolves.toMatchObject({ seconds: 25, plannedSeconds: 25, maxSeconds: 30, requests: 150, completedTicks: 25 })
    const batch = ['owner', 'emp001'].flatMap(login => ['/api/workspace', '/api/chats/unread', '/api/notifications/unread'].map(endpoint => ['GET', endpoint, { cookie: `${SECRET}-${login}`, timeoutMs: 5000 }]))
    expect(f.api.request.mock.calls).toEqual(Array.from({ length: 25 }, () => batch).flat())
    expect(f.diagnostics).toMatchObject([{ outcome: 'success', elapsedSeconds: 25, targetRequests: 150, completedRequests: 150, completedTicks: 25 }])
    expect(f.api.close).toHaveBeenCalledExactlyOnceWith()
  })

  it('accepts all 150 sequential responses taking 27 seconds without dropping work', async () => {
    const f = fixture(180)
    await expect(runWarm(f.options)).resolves.toMatchObject({ seconds: 27, requests: 150, completedTicks: 25 })
    expect(f.api.request).toHaveBeenCalledTimes(150)
    expect(f.diagnostics[0]).toMatchObject({ outcome: 'success', maxSeconds: 30, lastRequest: { login: 'emp001', endpoint: '/api/notifications/unread', status: 200, durationMs: 180 } })
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('waits for an in-flight response before admitting the next request', async () => {
    const f = fixture()
    let release!: (reply: Awaited<ReturnType<typeof f.api.request>>) => void
    f.api.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const pending = runWarm(f.options)
    await vi.waitFor(() => expect(f.api.request).toHaveBeenCalledTimes(1))
    expect(f.api.close).not.toHaveBeenCalled()
    release({ status: 200, body: Buffer.from('{}') })
    await expect(pending).resolves.toMatchObject({ requests: 150, completedTicks: 25 })
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('accepts the inclusive 30-second boundary only after all 150 valid responses', async () => {
    const f = fixture(200)
    await expect(runWarm(f.options)).resolves.toMatchObject({ seconds: 30, requests: 150, completedTicks: 25 })
    expect(f.api.request).toHaveBeenCalledTimes(150)
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('stops immediately after the response crossing 30 seconds, without finishing its batch', async () => {
    const f = fixture(210)
    await expect(runWarm(f.options)).rejects.toThrow('30-second maximum')
    expect(f.api.request).toHaveBeenCalledTimes(143)
    expect(f.diagnostics).toMatchObject([{ outcome: 'failed', failure: 'budget', elapsedSeconds: 30.03, completedRequests: 143, completedTicks: 23, lastRequest: { login: 'emp001', endpoint: '/api/chats/unread', status: 200, durationMs: 210 } }])
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('sends no further request if a timer wakes after the maximum', async () => {
    const f = fixture()
    f.options.sleep.mockImplementationOnce(async () => { f.advance(30_001) })
    await expect(runWarm(f.options)).rejects.toThrow('30-second maximum')
    expect(f.api.request).toHaveBeenCalledTimes(6)
    expect(f.diagnostics[0]).toMatchObject({ failure: 'budget', completedRequests: 6, completedTicks: 1 })
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('waits again after an early timer wake, rather than returning a sub-25-second success', async () => {
    const f = fixture()
    f.options.sleep.mockImplementationOnce(async (ms) => { f.advance(ms - 1.06) })
    const result = await runWarm(f.options)
    expect(result.seconds).toBeGreaterThanOrEqual(25)
    expect(result.seconds).toBeLessThanOrEqual(30)
    expect(f.options.sleep.mock.calls.every(([ms]) => ms >= 1)).toBe(true)
    expect(f.options.sleep.mock.calls.length).toBeGreaterThan(25)
    expect(f.api.request).toHaveBeenCalledTimes(150)
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it.each([
    { status: 502, body: Buffer.from(SECRET), failure: 'status' },
    { status: 200, body: Buffer.from(`invalid JSON ${SECRET}`), failure: 'json' },
  ])('records a safe $failure failure without response text or cookies', async ({ status, body, failure }) => {
    const f = fixture(3, index => index === 3 ? { status, body } : { status: 200, body: Buffer.from('{}') })
    const error = await runWarm(f.options).catch(error => error as Error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toContain(SECRET)
    expect(JSON.stringify(f.diagnostics)).not.toContain(SECRET)
    expect(f.diagnostics).toMatchObject([{ outcome: 'failed', failure, completedRequests: 3, completedTicks: 0, lastRequest: { endpoint: '/api/notifications/unread', status, durationMs: 3 } }])
    expect(f.api.request).toHaveBeenCalledTimes(3)
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('does not leak a rejected transport error and always closes the API', async () => {
    const f = fixture()
    f.api.request.mockImplementationOnce(async () => { f.advance(7); throw new Error(SECRET) })
    await expect(runWarm(f.options)).rejects.toThrow('Warmup request failed')
    expect(f.diagnostics).toMatchObject([{ failure: 'request', completedRequests: 0, lastRequest: { status: null, durationMs: 7 } }])
    expect(JSON.stringify(f.diagnostics)).not.toContain(SECRET)
    expect(f.api.close).toHaveBeenCalledOnce()
  })

  it('writes a failure diagnostic before throwing, using an exclusive file that cannot be overwritten', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'task-manager-warm-unit-'))
    const file = path.join(directory, 'warm.json.diagnostic.json')
    const f = fixture(210)
    f.options.writeDiagnostic.mockImplementation(value => saveWarmDiagnostic(file, value))
    try {
      await expect(runWarm(f.options)).rejects.toThrow('30-second maximum')
      const raw = await readFile(file, 'utf8')
      expect(JSON.parse(raw)).toMatchObject({ failure: 'budget', completedRequests: 143, elapsedSeconds: 30.03 })
      await expect(saveWarmDiagnostic(file, JSON.parse(raw) as WarmDiagnostic)).rejects.toMatchObject({ code: 'EEXIST' })
      expect(await readFile(file, 'utf8')).toBe(raw)
      expect(f.api.close).toHaveBeenCalledOnce()
    } finally { await unlink(file); await rmdir(directory) }
  })

  it('fails safely and closes the API when diagnostic storage fails', async () => {
    const f = fixture()
    f.options.writeDiagnostic.mockRejectedValue(new Error(SECRET))
    await expect(runWarm(f.options)).rejects.toThrow('Warmup diagnostic could not be saved')
    expect(f.api.close).toHaveBeenCalledOnce()
  })
})
