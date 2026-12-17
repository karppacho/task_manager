// CLI: npm run password:link -w apps/server -- --login <логин>
// Prints a link for a new password («Новый пароль») for an account that has a password and a code from the app. It is the way to give
// the link to the owner (the card does not: checkAccountAction), whom `create-owner --reset` would strip of everything. The person
// sets the new password with the current code from the app (or a recovery code); the code, Telegram and the assistants stay.
import { parseArgs } from 'node:util'
import { Login } from '@task-manager/shared/model'
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { ApiHttpError } from '../http/errors'
import { createPasswordLinkForLogin } from '../modules/auth/password-link'

const USAGE = 'Использование: npm run password:link -w apps/server -- --login <логин>'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

let args: { login?: string }
try {
  args = parseArgs({ options: { login: { type: 'string' } } }).values
} catch (error) {
  fail(`${(error as Error).message}\n${USAGE}`)
}
const login = Login.safeParse(args.login)
if (!login.success) fail(`Нужен логин сотрудника.\n${USAGE}`)

const config = loadConfig()
if (!config.DATABASE_URL) fail('DATABASE_URL не задан. Скопируйте apps/server/.env.example в apps/server/.env.')

const { db, close } = createDb(config.DATABASE_URL, { max: 1 })
try {
  const issued = await createPasswordLinkForLogin(db, login.data, config.PUBLIC_URL)
  if (!issued) fail(`Логина ${login.data} нет.`)
  console.log(`Ссылка для нового пароля ${issued.user.login} (действует до ${issued.link.expiresAt}, работает один раз):`)
  console.log(issued.link.inviteUrl)
  console.log('Сотруднику понадобится код из приложения (или резервный код). Прежняя ссылка для нового пароля, если была, больше не работает.')
} catch (error) {
  console.error('Не удалось выдать ссылку:', error instanceof ApiHttpError ? (error.body.message ?? error.body.error) : (error as Error).message)
  process.exitCode = 1
} finally {
  await close()
}
