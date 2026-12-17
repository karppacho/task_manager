// CLI: npm run onboarding:offer -w apps/server -- --login <login>
//      npm run onboarding:offer -w apps/server -- --all
// --login: offers the first-entry overview to the person again, as at their very first entry: with HELP_TOURS on, the welcome
// «Добро пожаловать в Task manager» comes at their next look at the app (F5). For checking the welcome on the stand with an account
// that has worked before; it changes this person's overview only.
// --all: the welcome for every active employee who has not had the overview yet (PM, 03.11: once on the stand after migration
// 0012). Those who were offered it, put it off, began, went through or skipped it are left as they are.
import { parseArgs } from 'node:util'
import { and, eq, isNull } from 'drizzle-orm'
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { users } from '../db/schema'
import { offerAgain, offerToAll } from '../modules/onboarding/service'

const USAGE = 'Использование: npm run onboarding:offer -w apps/server -- --login <логин>  или  -- --all'

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

let args: { login?: string; all?: boolean }
try {
  args = parseArgs({ options: { login: { type: 'string' }, all: { type: 'boolean' } } }).values
} catch (error) {
  fail(`${(error as Error).message}\n${USAGE}`)
}
if (!args.login === !args.all) fail(USAGE)

const config = loadConfig()
if (!config.DATABASE_URL) fail('DATABASE_URL не задан. Скопируйте apps/server/.env.example в apps/server/.env.')

const { db, close } = createDb(config.DATABASE_URL, { max: 1 })
try {
  if (args.all) {
    const { offered, kept } = await offerToAll(db)
    console.log(`Приветствие покажется при следующем открытии приложения — сотрудников: ${offered} (нужен HELP_TOURS=1 на сервере).`)
    if (kept > 0) console.log(`Не тронуты — обзор уже предложен, отложен, начат, пройден или пропущен: ${kept}.`)
  } else {
    const login = args.login!.toLowerCase()
    const [user] = await db
      .select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(and(eq(users.login, login), isNull(users.disabledAt)))
    if (!user) fail(`Действующего сотрудника с логином ${args.login} нет.`)
    await offerAgain(db, user.id)
    console.log(`${user.firstName} ${user.lastName}: приветствие покажется при следующем открытии приложения (нужен HELP_TOURS=1 на сервере).`)
  }
} finally {
  await close()
}
