#!/usr/bin/env node
// Manual, read-only health checks. No installer, scheduler, credentials or retries.
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const OWNER_FILE = '.taskmanager-uptime-monitor'
const LOCK_FILE = '.taskmanager-uptime-monitor.lock'
const MAX_BODY = 2048
const DEFAULT_BYTES = 1024 * 1024
const DEFAULT_FILES = 4
const fail = (code) => { throw new Error(code) }
const safeCode = (error, fallback) => /^[a-z_]+$/.test(error?.message ?? '') ? error.message : fallback

export function validateUrl(input) {
  let url
  try { url = new URL(input) } catch { fail('invalid_url') }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(input) ||
      url.pathname !== '/api/health' || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    fail('invalid_url')
  }
  return url.href
}

function numberOption(value, min, max) {
  if (!/^\d+(?:\.\d+)?$/.test(String(value))) fail('invalid_number')
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) fail('invalid_number')
  return number
}

export function parseArgs(args) {
  const values = {}
  const allowed = new Set(['--url', '--interval', '--timeout', '--out', '--vantage'])
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (key === '--once' || key === '--help') {
      if (values[key]) fail('duplicate_option')
      values[key] = true
    } else {
      if (!allowed.has(key) || values[key] !== undefined || !args[i + 1] || args[i + 1].startsWith('--')) fail('invalid_option')
      values[key] = args[++i]
    }
  }
  if (values['--help']) return { help: true }
  if (!values['--url'] || !values['--out']) fail('missing_option')
  const vantage = values['--vantage'] ?? hostname()
  if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(vantage)) fail('invalid_vantage')
  return {
    url: validateUrl(values['--url']), out: values['--out'], vantage,
    intervalMs: numberOption(values['--interval'] ?? 30, 1, 3600) * 1000,
    timeoutMs: numberOption(values['--timeout'] ?? 8, 0.1, 120) * 1000,
    once: values['--once'] ?? false,
  }
}

function networkError(error) {
  const code = error?.cause?.code ?? error?.code ?? ''
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns'
  if (code === 'ECONNREFUSED') return 'connection_refused'
  if (/CERT|TLS|SSL/.test(code)) return 'tls'
  return 'network'
}

export async function probeHealth(url, { timeoutMs = 8000, signal, fetchImpl = fetch } = {}) {
  url = validateUrl(url)
  const started = performance.now()
  const checkedAt = new Date().toISOString()
  const controller = new AbortController()
  let timedOut = false
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  let status = null
  let error = null
  let reader
  try {
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }, signal: controller.signal,
    })
    status = response.status
    reader = response.body?.getReader()
    if (status !== 200) {
      error = 'http_status'
    } else if (!reader) {
      error = 'invalid_health'
    } else {
      const chunks = []
      let bytes = 0
      while (true) {
        const part = await reader.read()
        if (part.done) break
        bytes += part.value.byteLength
        if (bytes > MAX_BODY) { error = 'body_too_large'; break }
        chunks.push(Buffer.from(part.value))
      }
      if (!error) {
        try {
          if (JSON.parse(Buffer.concat(chunks).toString('utf8'))?.status !== 'ok') error = 'invalid_health'
        } catch { error = 'invalid_health' }
      }
    }
  } catch (caught) {
    error = timedOut ? 'timeout' : signal?.aborted ? 'aborted' : networkError(caught)
  } finally {
    // Abort also closes a stalled or overlong body; never read or log response text.
    controller.abort()
    if (reader) { try { await reader.cancel() } catch { /* already aborted */ } }
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
  return { checkedAt, completedAt: new Date().toISOString(), success: error === null, status,
    elapsedMs: Math.round(performance.now() - started), error }
}

export function createTransitionTracker() {
  let lastSuccess = null
  let firstFailure = null
  let lastFailure = null
  return (sample) => {
    const at = sample.completedAt
    if (sample.success) {
      const transition = firstFailure ? { type: 'recovery', lastSuccess, firstFailure, lastFailure, firstSuccess: at } : null
      lastSuccess = at
      firstFailure = lastFailure = null
      return transition
    }
    const first = firstFailure === null
    if (first) firstFailure = at
    lastFailure = at
    return first ? { type: 'down', lastSuccess, firstFailure, lastFailure, firstSuccess: null } : null
  }
}

async function statIfExists(path) {
  try { return await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

async function validateDirectory(path) {
  let cursor = path
  while (true) {
    const stat = await statIfExists(cursor)
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) fail('unsafe_output_path')
    const parent = dirname(cursor)
    if (cursor === parent) break
    cursor = parent
  }
}

function regular(stat) { return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 }

async function checkedOpen(path, flags) {
  const before = await statIfExists(path)
  if (before && !regular(before)) fail('unsafe_output_file')
  const handle = await open(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600)
  const after = await handle.stat()
  if (!regular(after) || (before && (before.ino !== after.ino || before.dev !== after.dev))) {
    await handle.close()
    fail('unsafe_output_file')
  }
  return handle
}

async function readSmallFile(path) {
  const handle = await checkedOpen(path, constants.O_RDONLY)
  try {
    if ((await handle.stat()).size > 256) fail('foreign_output_file')
    return await handle.readFile('utf8')
  } finally { await handle.close() }
}

// A dedicated directory plus a per-file ownership header prevents overwriting
// unrelated files. Ring slots are truncated only after validation; no renames.
export async function createLogWriter(output, { maxBytes = DEFAULT_BYTES, maxFiles = DEFAULT_FILES } = {}) {
  if (typeof output !== 'string' || !output.trim() || output.includes('\0')) fail('invalid_output_path')
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 16 * DEFAULT_BYTES ||
      !Number.isInteger(maxFiles) || maxFiles < 2 || maxFiles > 16) fail('invalid_log_bounds')
  const directory = resolve(output)
  if (directory === parse(directory).root) fail('unsafe_output_path')
  await validateDirectory(directory)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await validateDirectory(directory)
  const ownerPath = join(directory, OWNER_FILE)
  let owner
  if (!await statIfExists(ownerPath)) {
    if ((await readdir(directory)).length) fail('output_not_empty')
    owner = randomUUID()
    const handle = await checkedOpen(ownerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)
    try { await handle.writeFile(`taskmanager-uptime-monitor-v1:${owner}\n`) } finally { await handle.close() }
  } else {
    const match = /^taskmanager-uptime-monitor-v1:([a-f0-9-]{36})\n$/.exec(await readSmallFile(ownerPath))
    if (!match) fail('foreign_output_file')
    owner = match[1]
  }
  const header = `${JSON.stringify({ type: 'monitor_file', schema: 1, owner })}\n`
  const lockPath = join(directory, LOCK_FILE)
  let lock
  try { lock = await checkedOpen(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL) }
  catch (error) { if (error.code === 'EEXIST') fail('output_in_use'); throw error }
  const lockToken = randomUUID()
  await lock.writeFile(lockToken)
  const lockStat = await lock.stat()
  let closed = false
  let slot = 0
  let tailTime = -1
  let bytes = 0
  const slotPath = (index) => {
    const file = join(directory, `uptime-${index}.jsonl`)
    if (dirname(file) !== directory || basename(file) !== `uptime-${index}.jsonl`) fail('unsafe_output_file')
    return file
  }
  async function validateHeader(handle) {
    const stat = await handle.stat()
    if (stat.size > maxBytes) fail('invalid_existing_log_size')
    const buffer = Buffer.alloc(Buffer.byteLength(header))
    const result = await handle.read(buffer, 0, buffer.length, 0)
    if (result.bytesRead !== buffer.length || buffer.toString('utf8') !== header) fail('foreign_output_file')
    return stat
  }
  async function close() {
    if (closed) return
    closed = true
    await lock.close()
    await validateDirectory(directory)
    const current = await statIfExists(lockPath)
    if (current && regular(current) && current.ino === lockStat.ino && current.dev === lockStat.dev &&
        await readSmallFile(lockPath) === lockToken) await unlink(lockPath)
  }
  try {
    for (const name of await readdir(directory)) {
      if (!/^uptime-\d+\.jsonl$/.test(name)) continue
      const index = Number(name.slice(7, -6))
      if (index >= maxFiles || name !== `uptime-${index}.jsonl`) fail('invalid_existing_log_count')
      const handle = await checkedOpen(slotPath(index), constants.O_RDONLY)
      let stat
      try { stat = await validateHeader(handle) } finally { await handle.close() }
      if (stat.mtimeMs >= tailTime) { tailTime = stat.mtimeMs; slot = index; bytes = stat.size }
    }
  } catch (error) { await close(); throw error }
  return {
    directory, maxBytes, maxFiles,
    async append(record) {
      if (closed) fail('writer_closed')
      const line = `${JSON.stringify(record)}\n`
      const length = Buffer.byteLength(line)
      if (length + Buffer.byteLength(header) > maxBytes) fail('record_too_large')
      await validateDirectory(directory)
      let rotate = false
      if (bytes + length > maxBytes) { slot = (slot + 1) % maxFiles; rotate = true }
      const file = slotPath(slot)
      const exists = await statIfExists(file)
      const handle = await checkedOpen(file, exists ? constants.O_RDWR : constants.O_RDWR | constants.O_CREAT | constants.O_EXCL)
      try {
        if (exists) {
          const stat = await validateHeader(handle)
          bytes = stat.size
        }
        if (!exists || rotate) {
          await handle.truncate(0)
          await handle.write(header, 0, 'utf8')
          bytes = Buffer.byteLength(header)
        }
        if (bytes + length > maxBytes) fail('invalid_existing_log_size')
        await handle.write(line, bytes, 'utf8')
        bytes += length
      } finally { await handle.close() }
    },
    close,
  }
}

export async function runMonitor(options, { signal, probe = probeHealth, writer, onTransition = () => {}, wait = delay } = {}) {
  const track = createTransitionTracker()
  const runId = randomUUID()
  while (!signal?.aborted) {
    const sample = await probe(options.url, { timeoutMs: options.timeoutMs, signal })
    if (signal?.aborted && sample.error === 'aborted') break
    const transition = track(sample)
    const record = { schema: 1, type: 'probe', runId, vantage: options.vantage, target: options.url,
      intervalMs: options.intervalMs, timeoutMs: options.timeoutMs, ...sample, transition }
    await writer.append(record)
    if (transition) onTransition(record)
    if (options.once || signal?.aborted) break
    // Wait after completion: at most one request, no catch-up burst after sleep.
    try { await wait(options.intervalMs, undefined, { signal }) }
    catch (error) { if (!signal?.aborted) throw error }
  }
}

async function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) }
  catch (error) { process.stderr.write(`${safeCode(error, 'invalid_arguments')}\n`); process.exitCode = 2; return }
  if (options.help) {
    process.stdout.write('Usage: node deploy/uptime-monitor.mjs --url https://HOST/api/health --interval 30 --timeout 8 --out DIRECTORY [--vantage NAME] [--once]\n' +
      'Manual only; Ctrl+C stops this process. Default vantage: local hostname. HTTP allowed only on loopback.\n' +
      'Use a dedicated empty directory. Journal: four JSONL ring slots, at most 1 MiB each. Existing lock: do not remove while another monitor runs.\n' +
      'Down/recovery times are observations, bounded by lastSuccess/firstFailure and lastFailure/firstSuccess. Gaps include interval and request duration.\n' +
      'A PC/VPN observation does not establish reachability from the public Internet. Body/status only; no response content, cookies or error messages are logged.\n')
    return
  }
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  let writer
  try {
    writer = await createLogWriter(options.out)
    process.stdout.write(`${JSON.stringify({ type: 'monitor_start', vantage: options.vantage, at: new Date().toISOString() })}\n`)
    await runMonitor(options, { signal: controller.signal, writer,
      onTransition: (record) => process.stdout.write(`${JSON.stringify({ type: record.transition.type, vantage: record.vantage, ...record.transition })}\n`) })
  } catch (error) { process.stderr.write(`${safeCode(error, 'monitor_failed')}\n`); process.exitCode = 1 }
  finally {
    try { await writer?.close() } catch { process.stderr.write('output_close_failed\n'); process.exitCode = 1 }
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
