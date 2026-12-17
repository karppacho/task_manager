// Prepare private target settings locally. Does not contact a database or a server.
import { randomBytes } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const value = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

try {
  if (args.includes('--help')) {
    console.log('node deploy/prepare-env.mjs --domain <confirmed-hostname> [--source-env <path>]')
    process.exit(0)
  }
  const domain = value('--domain')
  if (!domain || domain.length > 253 || domain.split('.').length < 2 || !domain.split('.').every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('Supply --domain with the confirmed hostname, without https://, port or path')
  }
  const source = parseEnv(await readFile(resolve(root, value('--source-env') ?? 'apps/server/.env'), 'utf8'))
  const key = source.TOTP_ENCRYPTION_KEY
  if (!key || !/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').length !== 32) {
    throw new Error('Source must contain the original 32-byte base64 TOTP_ENCRYPTION_KEY')
  }
  if (source.FILE_STORAGE && source.FILE_STORAGE !== 'local') {
    throw new Error('These deployment files require local file storage; source uses another storage backend')
  }
  if (!!source.VAPID_PUBLIC_KEY !== !!source.VAPID_PRIVATE_KEY) {
    throw new Error('Source VAPID keys must be supplied together')
  }
  const privateDir = resolve(root, 'deploy/private')
  await mkdir(privateDir, { recursive: true, mode: 0o700 })
  for (const name of ['app.env', 'stack.env']) {
    try {
      await access(resolve(privateDir, name))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    throw Object.assign(new Error('Target credentials already exist'), { code: 'EEXIST' })
  }
  const app = ['# Original source keys. Keep private. Telegram is enabled separately at cutover.']
  for (const name of ['TOTP_ENCRYPTION_KEY', 'VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) {
    if (!source[name]) continue
    if (/[\r\n'\u0000]/.test(source[name])) throw new Error('Unsupported characters in ' + name)
    // Single quotes preserve literal $ signs when Compose reads this file.
    app.push(`${name}='${source[name]}'`)
  }
  app.push('HELP_TOURS=1', 'TELEGRAM_POLLING=0', '')
  const stack = [
    `TASKS_DOMAIN=${domain.toLowerCase()}`, 'TASKS_BIND_IP=',
    'TASKS_HTTP_PORT=18080', 'TASKS_HTTPS_PORT=18443', 'TASKS_IMAGE_TAG=local',
    `POSTGRES_ADMIN_PASSWORD=${randomBytes(32).toString('hex')}`,
    `TASKS_DB_PASSWORD=${randomBytes(32).toString('hex')}`, '',
  ]
  // Exclusive creation: never replace credentials of an initialized target.
  for (const [name, content] of [['app.env', app.join('\n')], ['stack.env', stack.join('\n')]]) {
    const path = resolve(privateDir, name)
    await writeFile(path, content, { flag: 'wx', mode: 0o600 })
    console.log('Created ' + path)
  }
  console.log('Set TASKS_BIND_IP in deploy/private/stack.env before deployment. No database changes.')
  console.log('Also preserve any non-default application settings explicitly; see apps/server/.env.example.')
} catch (error) {
  // Do not print parsed environment values or the underlying file contents.
  console.error(error.code === 'EEXIST'
    ? 'FAIL: target credentials already exist; nothing was overwritten. Check both private files before proceeding.'
    : 'FAIL: ' + error.message)
  process.exitCode = 1
}
