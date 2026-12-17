// Export a final consistent snapshot after the operator has stopped the source app.
// Binary pg_dump output goes directly to disk, avoiding PowerShell text redirection.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const value = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const output = resolve(root, 'deploy/private', 'migration-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex'))

async function command(program, argv, target, input) {
  const child = spawn(program, argv, { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const completed = new Promise((resolveExit, reject) => {
    child.on('error', reject)
    child.on('close', (code) => code === 0 ? resolveExit() : reject(new Error(program + ' failed; snapshot is incomplete')))
  })
  child.stderr.resume() // Do not log database contents or credentials on a failed command.
  const streams = [completed]
  if (target) streams.push(pipeline(child.stdout, createWriteStream(target, { flags: 'wx', mode: 0o600 })))
  else child.stdout.resume()
  // pipeline closes stdin, and propagates EPIPE if the command fails early.
  streams.push(pipeline((await import('node:stream')).Readable.from(input ? [input] : []), child.stdin))
  await Promise.all(streams)
}

async function hash(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

async function rejectLinks(path) {
  if ((await lstat(path)).isSymbolicLink()) throw new Error('Storage path is a symlink or junction')
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Storage contains a symlink or junction; inspect it before exporting')
    if (entry.isDirectory()) await rejectLinks(resolve(path, entry.name))
    else if (!entry.isFile()) throw new Error('Storage contains a non-regular file')
  }
}

try {
  if (args.includes('--help')) {
    console.log('node deploy/snapshot.mjs --source-stopped --container <source-postgres-container> --database <name> --user <name> --storage <source-files-directory>')
    process.exit(0)
  }
  if (!args.includes('--source-stopped')) throw new Error('Stop the source task-manager app first; then pass --source-stopped. This script never stops it for you.')
  const container = value('--container')
  const database = value('--database')
  const user = value('--user')
  const storageArg = value('--storage')
  if (![container, database, user, storageArg].every(Boolean)) throw new Error('Supply --container, --database, --user and --storage explicitly; see --help')
  if (![container, database, user].every((item) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(item))) throw new Error('Unsupported container, database or role name')
  const storage = resolve(root, storageArg)
  const fromStorage = relative(storage, output)
  if (!isAbsolute(fromStorage) && fromStorage !== '..' && !fromStorage.startsWith('..' + sep)) {
    throw new Error('Snapshot output cannot be inside source storage')
  }
  await rejectLinks(storage)
  await mkdir(output, { recursive: true, mode: 0o700 })
  const counts = await readFile(resolve(root, 'deploy/data-counts.sql'), 'utf8')
  await command('docker', ['exec', container, 'pg_dump', '-U', user, '-d', database, '--format=custom', '--no-owner', '--no-acl'], resolve(output, 'database.dump'))
  await command('docker', ['exec', '-i', container, 'psql', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database], resolve(output, 'data-counts.txt'), counts)
  await command('tar', ['-cf', resolve(output, 'files.tar'), '-C', storage, '.'])
  const files = ['database.dump', 'data-counts.txt', 'files.tar']
  const sums = []
  for (const name of files) sums.push(await hash(resolve(output, name)) + '  ' + name)
  await writeFile(resolve(output, 'SHA256SUMS'), sums.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  // Only a fully completed export gets this marker.
  await writeFile(resolve(output, 'COMPLETE'), 'Source app was declared stopped by the operator. Keep it stopped through cutover.\n', { flag: 'wx', mode: 0o600 })
  console.log('Snapshot complete: ' + output)
  console.log('Source was only read. Transfer this private directory over SSH; never publish its contents.')
} catch (error) {
  console.error('FAIL: ' + error.message)
  console.error('Do not restore an incomplete snapshot. If created, its directory is: ' + output)
  process.exitCode = 1
}
