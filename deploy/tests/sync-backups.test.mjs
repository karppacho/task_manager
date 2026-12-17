import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'

const script = resolve('deploy/sync-backups.ps1')
const archive = 'taskmanager-backup-20261112T030000Z-abcdef.tar.gz'
const payload = Buffer.from('fixture-backup-no-secrets')
const descriptor = {
  schema: 1, archive, sha256: createHash('sha256').update(payload).digest('hex'),
  bytes: payload.length, createdAt: new Date().toISOString(),
}
const options = { skip: process.platform !== 'win32' }
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'taskmanager-backup-sync-test-'))
  const destination = join(root, 'backups')
  const ssh = join(root, 'mock-ssh.ps1')
  const scp = join(root, 'mock-scp.ps1')
  const list = join(root, 'list.json')
  const source = join(root, 'payload')
  const key = join(root, 'fake-key')
  const signal = join(root, 'ssh-started')
  const release = join(root, 'ssh-release')
  await Promise.all([
    writeFile(ssh, `if ($env:TASKMANAGER_TEST_DELAY -eq '1') { [IO.File]::WriteAllText($env:TASKMANAGER_TEST_SIGNAL, 'ready'); $wait = [Diagnostics.Stopwatch]::StartNew(); while (-not [IO.File]::Exists($env:TASKMANAGER_TEST_RELEASE)) { if ($wait.Elapsed.TotalSeconds -gt 180) { throw 'Test did not release mock SSH' }; Start-Sleep -Milliseconds 50 } }\nGet-Content -LiteralPath $env:TASKMANAGER_TEST_LIST -Raw\nexit 0\n`),
    writeFile(scp, `Copy-Item -LiteralPath $env:TASKMANAGER_TEST_SOURCE -Destination $args[$args.Length-1]\nexit 0\n`),
    writeFile(list, JSON.stringify([descriptor])), writeFile(source, payload), writeFile(key, 'not-an-ssh-key'),
  ])
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Server', 'backup@server.example.invalid', '-BackupDirectory', destination, '-IdentityFile', key, '-SshExecutable', ssh, '-ScpExecutable', scp]
  const env = { ...process.env, TASKMANAGER_TEST_LIST: list, TASKMANAGER_TEST_SOURCE: source, TASKMANAGER_TEST_SIGNAL: signal, TASKMANAGER_TEST_RELEASE: release }
  // A cold PowerShell startup can take over ten seconds on a busy Windows PC.
  const run = () => spawnSync('powershell.exe', args, { env, encoding: 'utf8', windowsHide: true, timeout: 120_000 })
  return { root, destination, ssh, scp, list, signal, release, args, env, run, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('downloads all missing archives, verifies existing archives and restricts directory ACL', options, async () => {
  const f = await fixture()
  try {
    const second = { ...descriptor, archive: archive.replace('abcdef', '123456') }
    await writeFile(f.list, JSON.stringify([descriptor, second]))
    const first = f.run()
    assert.equal(first.status, 0, first.stderr || first.stdout)
    assert.match(first.stdout, /downloaded=2/)
    assert.deepEqual(await readFile(join(f.destination, archive)), payload)
    assert.deepEqual(await readFile(join(f.destination, second.archive)), payload)
    const again = f.run()
    assert.equal(again.status, 0, again.stderr || again.stdout)
    assert.match(again.stdout, /downloaded=0 existingVerified=2/)
    const status = JSON.parse(await readFile(join(f.destination, 'last-sync.json'), 'utf8'))
    assert.equal(status.status, 'success')
    assert.equal(status.existingVerified, 2)
    assert.ok(status.successfulAt && status.attemptedAt && status.latestSourceAt)
    const acl = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$acl=Get-Acl -LiteralPath $env:TASKMANAGER_TEST_DEST; @($acl.Access | ForEach-Object {$_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value}) | ConvertTo-Json'],
    { env: { ...f.env, TASKMANAGER_TEST_DEST: f.destination }, encoding: 'utf8' })
    assert.equal(acl.status, 0, acl.stderr)
    const identities = JSON.parse(acl.stdout)
    assert.equal(identities.length, 2)
    assert.ok(identities.includes('S-1-5-18'))
  } finally { await f.cleanup() }
})

test('invalid descriptor prevents every download including preceding valid entries', options, async () => {
  const f = await fixture()
  try {
    await writeFile(f.list, JSON.stringify([descriptor, { ...descriptor, archive: '../escape.tar.gz' }]))
    assert.equal(f.run().status, 1)
    assert.ok(!(await readdir(f.destination)).some(name => name.endsWith('.tar.gz') || name.endsWith('.partial')))
  } finally { await f.cleanup() }
})

test('checksum failure publishes no final archive and removes only its partial', options, async () => {
  const f = await fixture()
  try {
    await writeFile(f.list, JSON.stringify([{ ...descriptor, sha256: '0'.repeat(64) }]))
    const result = f.run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /checksum verification failed/)
    const status = JSON.parse(await readFile(join(f.destination, 'last-sync.json'), 'utf8'))
    assert.equal(status.status, 'error')
    assert.match(status.failure, /checksum verification failed/)
    assert.ok(!JSON.stringify(status).includes('fake-key'))
    assert.ok(!(await readdir(f.destination)).some(name => name.endsWith('.tar.gz') || name.endsWith('.partial')))
  } finally { await f.cleanup() }
})

test('insufficient capacity fails before transfer and reports protected status', options, async () => {
  const f = await fixture()
  try {
    const { statfs } = await import('node:fs/promises')
    const stats = await statfs(f.root)
    await writeFile(f.list, JSON.stringify([{ ...descriptor, bytes: stats.bavail * stats.bsize + 3 * 1024 ** 3 }]))
    const result = f.run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Insufficient disk space/)
    assert.ok(!(await readdir(f.destination)).some(name => name.endsWith('.tar.gz') || name.endsWith('.partial')))
    assert.equal(JSON.parse(await readFile(join(f.destination, 'last-sync.json'), 'utf8')).status, 'error')
  } finally { await f.cleanup() }
})

test('empty listing fails instead of presenting backup protection as healthy', options, async () => {
  const f = await fixture()
  try {
    await writeFile(f.list, '[]')
    const result = f.run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /no completed backups/)
  } finally { await f.cleanup() }
})

test('an existing corrupt archive fails closed without overwrite', options, async () => {
  const f = await fixture()
  try {
    assert.equal(f.run().status, 0)
    const corrupt = Buffer.alloc(payload.length, 'x')
    await writeFile(join(f.destination, archive), corrupt)
    assert.equal(f.run().status, 1)
    assert.deepEqual(await readFile(join(f.destination, archive)), corrupt)
  } finally { await f.cleanup() }
})

test('concurrent invocation cannot start another transfer', options, async () => {
  const f = await fixture()
  let child
  try {
    child = spawn('powershell.exe', f.args, { env: { ...f.env, TASKMANAGER_TEST_DELAY: '1' }, windowsHide: true, stdio: 'pipe' })
    const done = new Promise(resolveExit => child.on('close', resolveExit))
    let errors = ''
    child.stdout.resume()
    child.stderr.on('data', chunk => { errors += chunk })
    for (let attempt = 0; attempt < 1200; attempt++) {
      try { await readFile(f.signal); break } catch { await setTimeout(100) }
    }
    assert.equal(await readFile(f.signal, 'utf8'), 'ready')
    const other = f.run()
    assert.equal(other.status, 1)
    assert.match(other.stderr, /already running/)
    await writeFile(f.release, 'continue')
    assert.equal(await done, 0, errors)
  } finally {
    await writeFile(f.release, 'continue')
    if (child && child.exitCode === null) {
      const closed = new Promise(resolveExit => child.on('close', resolveExit))
      child.kill()
      await closed
    }
    await f.cleanup()
  }
})

test('stale backups are still copied but report unsuccessful monitoring status', options, async () => {
  const f = await fixture()
  try {
    await writeFile(f.list, JSON.stringify([{ ...descriptor, createdAt: '2020-01-01T00:00:00Z' }]))
    const result = f.run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /older than 36 hours/)
    assert.deepEqual(await readFile(join(f.destination, archive)), payload)
  } finally { await f.cleanup() }
})

test('nonempty unmarked destination is preserved without ACL changes', options, async () => {
  const f = await fixture()
  try {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(f.destination)
    await writeFile(join(f.destination, 'user-file'), 'preserve')
    const result = f.run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, /existing nonempty unmarked/)
    assert.deepEqual(await readdir(f.destination), ['user-file'])
  } finally { await f.cleanup() }
})
