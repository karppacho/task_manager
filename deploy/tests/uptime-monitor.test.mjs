import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, readdir, rm, writeFile, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createLogWriter, createTransitionTracker, parseArgs, probeHealth, runMonitor, validateUrl } from '../uptime-monitor.mjs'

const health = 'https://example.test/api/health'
const baseArgs = ['--url', health, '--out', 'uptime-fixture', '--vantage', 'office-vpn']

async function cli(args) {
  const child = spawn(process.execPath, [resolve('deploy/uptime-monitor.mjs'), ...args], { windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const [code] = await once(child, 'close')
  return { code, stdout, stderr }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'taskmanager-uptime-test-'))
  // Only this test's freshly allocated temporary directory is removed.
  t.after(async () => {
    assert.equal(resolve(root), root)
    assert.equal(join(tmpdir(), root.slice(tmpdir().length + 1)), root)
    assert.match(root.slice(tmpdir().length + 1), /^taskmanager-uptime-test-[^\\/]+$/)
    await rm(root, { recursive: true, force: true })
  })
  return root
}

test('strict CLI input: safe target, intervals, vantage and no implicit installation', () => {
  const options = parseArgs([...baseArgs, '--interval', '30', '--timeout', '8', '--once'])
  assert.deepEqual(options, { url: health, out: 'uptime-fixture', vantage: 'office-vpn', intervalMs: 30000, timeoutMs: 8000, once: true })
  assert.equal(parseArgs(['--help']).help, true)
  assert.ok(parseArgs(['--url', health, '--out', 'fixture']).vantage)
  assert.equal(validateUrl('http://127.0.0.1:1234/api/health'), 'http://127.0.0.1:1234/api/health')
  assert.equal(validateUrl('http://[::1]:1234/api/health'), 'http://[::1]:1234/api/health')
  for (const url of ['http://example.test/api/health', 'https://user:secret@example.test/api/health',
    `${health}?token=secret`, `${health}#secret`, `${health}?`, `${health}#`, 'https://example.test/secret',
    'file:///api/health', 'http://localhost.example.test/api/health', 'invalid']) {
    assert.throws(() => validateUrl(url), /invalid_url/)
  }
  for (const args of [[], [...baseArgs, '--install'], [...baseArgs, '--interval', '0'],
    [...baseArgs, '--timeout', 'Infinity'], [...baseArgs, '--timeout', '121'],
    [...baseArgs, '--vantage', 'secret\ntext'], [...baseArgs, '--out', 'second'], [...baseArgs, '--once', '--once']]) {
    assert.throws(() => parseArgs(args))
  }
})

test('real local HTTP probe: health content, redirects, bounded body, header/body timeout and abort', async (t) => {
  let serve = (_request, response) => response.end('{"status":"ok"}')
  let hits = 0
  const server = createServer((request, response) => { hits++; serve(request, response) })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolveClose) => server.close(resolveClose))
  })
  const url = `http://127.0.0.1:${server.address().port}/api/health`
  const check = () => probeHealth(url, { timeoutMs: 400 })
  const success = await check()
  assert.equal(success.success, true)
  assert.equal(success.status, 200)
  assert.equal(success.error, null)
  assert.match(success.checkedAt, /^\d{4}-\d\d-\d\dT.*Z$/)
  assert.ok(success.completedAt >= success.checkedAt)
  assert.ok(success.elapsedMs >= 0)
  const root = await fixture(t)
  const out = join(root, 'once')
  const one = await cli(['--url', url, '--out', out, '--vantage', 'test-loopback', '--once'])
  assert.equal(one.code, 0, one.stderr)
  assert.equal(one.stderr, '')
  const lines = (await readFile(join(out, 'uptime-0.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 2)
  assert.equal(lines[1].success, true)
  assert.equal(lines[1].vantage, 'test-loopback')
  assert.equal(lines[1].intervalMs, 30000)
  assert.equal((await readdir(out)).some((name) => name.endsWith('.lock')), false)

  serve = (_request, response) => response.end('<html>secret session cookie</html>')
  assert.equal((await check()).error, 'invalid_health')
  serve = (_request, response) => response.end('{"status":"down"}')
  assert.equal((await check()).error, 'invalid_health')
  serve = (_request, response) => { response.writeHead(302, { Location: '/secret?token=private' }); response.end() }
  const before = hits
  const redirect = await check()
  assert.equal(redirect.error, 'http_status')
  assert.equal(redirect.status, 302)
  assert.equal(hits - before, 1, 'redirect was not followed')
  serve = (_request, response) => { response.statusCode = 503; response.end('secret') }
  assert.equal((await check()).error, 'http_status')
  serve = (_request, response) => response.end('x'.repeat(2049))
  assert.equal((await check()).error, 'body_too_large')
  serve = (_request, response) => { response.writeHead(200); response.flushHeaders(); response.write('{') }
  const bodyTimeout = await check()
  assert.equal(bodyTimeout.status, 200)
  assert.equal(bodyTimeout.error, 'timeout')
  serve = () => {}
  assert.equal((await check()).error, 'timeout')
  const controller = new AbortController()
  const pending = probeHealth(url, { timeoutMs: 5000, signal: controller.signal })
  controller.abort()
  assert.equal((await pending).error, 'aborted')
  assert.doesNotMatch(JSON.stringify([success, redirect, bodyTimeout]), /secret|private|cookie/)
})

test('probe logs only enumerated errors, never transport exception details', async () => {
  for (const [code, expected] of [['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'], ['ECONNREFUSED', 'connection_refused'],
    ['CERT_HAS_EXPIRED', 'tls'], ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'], ['ECONNRESET', 'network']]) {
    const sample = await probeHealth(health, { fetchImpl: async () => {
      throw Object.assign(new Error('secret token and cookies'), { cause: { code } })
    } })
    assert.equal(sample.error, expected)
    assert.equal(sample.success, false)
    assert.equal(sample.status, null)
    assert.doesNotMatch(JSON.stringify(sample), /secret|token|cookies/)
  }
})

test('one down/recovery per outage with honest observation boundaries, including initially down', () => {
  const track = createTransitionTracker()
  const sample = (success, second) => ({ success, completedAt: `2026-11-17T12:00:${second}Z` })
  assert.equal(track(sample(true, '00')), null)
  assert.deepEqual(track(sample(false, '30')), {
    type: 'down', lastSuccess: sample(true, '00').completedAt, firstFailure: sample(false, '30').completedAt,
    lastFailure: sample(false, '30').completedAt, firstSuccess: null,
  })
  assert.equal(track(sample(false, '40')), null)
  assert.deepEqual(track(sample(true, '50')), {
    type: 'recovery', lastSuccess: sample(true, '00').completedAt, firstFailure: sample(false, '30').completedAt,
    lastFailure: sample(false, '40').completedAt, firstSuccess: sample(true, '50').completedAt,
  })
  assert.equal(track(sample(true, '55')), null)
  assert.equal(createTransitionTracker()(sample(false, '00')).lastSuccess, null)
})

test('bounded ring rotation survives reopen, locks concurrent writer and preserves unrelated data', async (t) => {
  const root = await fixture(t)
  const out = join(root, 'logs')
  const options = { maxBytes: 1024, maxFiles: 3 }
  let writer = await createLogWriter(out, options)
  t.after(() => writer.close())
  await assert.rejects(createLogWriter(out, options), /output_in_use/)
  const unrelated = join(out, 'user-note.txt')
  await writeFile(unrelated, 'keep me')
  for (let i = 0; i < 30; i++) await writer.append({ type: 'probe', number: i, padding: 'x'.repeat(180) })
  const names = (await readdir(out)).filter((name) => name.endsWith('.jsonl'))
  assert.equal(names.length, 3)
  for (const name of names) {
    assert.ok((await stat(join(out, name))).size <= 1024)
    const lines = (await readFile(join(out, name), 'utf8')).trim().split('\n').map(JSON.parse)
    assert.equal(lines[0].type, 'monitor_file')
    assert.equal(lines[0].schema, 1)
  }
  await writer.close()
  writer = await createLogWriter(out, options)
  await writer.append({ type: 'probe', number: 31 })
  await assert.rejects(writer.append({ padding: 'x'.repeat(1024) }), /record_too_large/)
  assert.equal(await readFile(unrelated, 'utf8'), 'keep me')
  await writer.close()
  assert.equal((await readdir(out)).includes('.taskmanager-uptime-monitor.lock'), false)
})

test('refuses root, existing unrelated directory, forged marker, foreign slot and linked output', async (t) => {
  const root = await fixture(t)
  await assert.rejects(createLogWriter(parse(root).root), /unsafe_output_path/)
  await assert.rejects(createLogWriter(''), /invalid_output_path/)
  await assert.rejects(createLogWriter(root, { maxBytes: 10 }), /invalid_log_bounds/)
  await writeFile(join(root, 'user.txt'), 'do not touch')
  await assert.rejects(createLogWriter(root), /output_not_empty/)
  assert.equal(await readFile(join(root, 'user.txt'), 'utf8'), 'do not touch')
  const fake = join(root, 'fake')
  const own = await createLogWriter(fake)
  await own.append({ type: 'probe' })
  await own.close()
  await writeFile(join(fake, 'uptime-0.jsonl'), 'user file: do not overwrite')
  await assert.rejects(createLogWriter(fake), /foreign_output_file/)
  assert.equal(await readFile(join(fake, 'uptime-0.jsonl'), 'utf8'), 'user file: do not overwrite')
  await writeFile(join(fake, '.taskmanager-uptime-monitor'), 'foreign')
  await assert.rejects(createLogWriter(fake), /foreign_output_file/)
  const link = join(root, 'linked')
  // Windows directory junctions require no symbolic-link developer privileges.
  await symlink(fake, link, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(createLogWriter(link), /unsafe_output_path/)
})

test('rotation refuses a slot replaced with foreign content without truncating it', async (t) => {
  const root = await fixture(t)
  const writer = await createLogWriter(join(root, 'logs'), { maxBytes: 1024, maxFiles: 2 })
  t.after(() => writer.close())
  await writer.append({ padding: 'x'.repeat(700) })
  const foreign = join(root, 'logs', 'uptime-1.jsonl')
  await writeFile(foreign, 'foreign content')
  await assert.rejects(writer.append({ padding: 'x'.repeat(700) }), /foreign_output_file/)
  assert.equal(await readFile(foreign, 'utf8'), 'foreign content')
})

test('sequential cycle waits after completed writes and never catches up; stop cancels its own wait', async () => {
  const order = []
  const records = []
  const controller = new AbortController()
  let active = 0
  let calls = 0
  await runMonitor({ url: health, intervalMs: 30, timeoutMs: 8, vantage: 'test' }, {
    signal: controller.signal,
    probe: async () => {
      assert.equal(active++, 0)
      const number = ++calls
      order.push(`probe${number}`)
      await delay(5)
      active--
      return { checkedAt: new Date().toISOString(), completedAt: new Date().toISOString(), success: number !== 2,
        status: number === 2 ? 503 : 200, elapsedMs: 5, error: number === 2 ? 'http_status' : null }
    },
    writer: { append: async (record) => { records.push(record); order.push(`write${calls}`) } },
    wait: async (ms, _value, { signal }) => {
      assert.equal(ms, 30)
      assert.equal(active, 0)
      order.push(`wait${calls}`)
      if (calls === 3) { controller.abort(); throw Object.assign(new Error(), { name: 'AbortError' }) }
      assert.equal(signal.aborted, false)
    },
  })
  assert.deepEqual(order, ['probe1', 'write1', 'wait1', 'probe2', 'write2', 'wait2', 'probe3', 'write3', 'wait3'])
  assert.equal(records.length, 3)
  assert.equal(records[1].transition.type, 'down')
  assert.equal(records[2].transition.type, 'recovery')
  assert.equal(records[0].vantage, 'test')
  assert.equal(records[0].target, health)
  assert.equal(new Set(records.map((record) => record.runId)).size, 1)
})

test('once writes one probe; caller abort is not recorded as an availability incident', async () => {
  const records = []
  const options = { url: health, intervalMs: 30000, timeoutMs: 8000, vantage: 'test', once: true }
  await runMonitor(options, {
    writer: { append: async (record) => records.push(record) },
    probe: async () => ({ success: true, completedAt: new Date().toISOString(), error: null }),
    wait: async () => assert.fail('once must not wait'),
  })
  assert.equal(records.length, 1)
  const controller = new AbortController()
  await runMonitor(options, {
    signal: controller.signal,
    writer: { append: async () => assert.fail('abort is not an outage') },
    probe: async () => { controller.abort(); return { success: false, error: 'aborted' } },
  })
})

test('CLI rejects secret URL without exposing it, has help and performs no automatic request', async () => {
  const invalid = await cli(['--url', `${health}?token=SUPER_SECRET`, '--out', 'must-not-create'])
  assert.equal(invalid.code, 2)
  assert.equal(invalid.stderr, 'invalid_url\n')
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /SUPER_SECRET|token/)
  const help = await cli(['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /Usage:/)
  assert.match(help.stdout, /VPN/)
})
