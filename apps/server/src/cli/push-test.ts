// CLI: npm run push:test -w apps/server -- --login <login> [--task <id>]
// Sends a test push with a link to a task to every device of the person, the way the server sends its own (the same lookup
// around a VPN's stub addresses). For checking the way from a tapped push to the task on a phone without a second account:
// pushes about one's own actions do not come. Without --task it takes the newest task the person is the author or
// responsible of.
import { parseArgs } from 'node:util'
import { and, desc, eq, isNull, or } from 'drizzle-orm'
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { tasks, users } from '../db/schema'
import { urlFor } from '../modules/notifications/service'
import { sendPushToUser } from '../modules/push/service'

const USAGE = 'Использование: npm run push:test -w apps/server -- --login <логин> [--task <id задачи>]'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

let args: { login?: string; task?: string }
try {
  args = parseArgs({ options: { login: { type: 'string' }, task: { type: 'string' } } }).values
} catch (error) {
  fail(`${(error as Error).message}\n${USAGE}`)
}
if (!args.login) fail(USAGE)
if (args.task && !UUID.test(args.task)) fail(`Это не id задачи: ${args.task}\n${USAGE}`)

const config = loadConfig()
if (!config.DATABASE_URL) fail('DATABASE_URL не задан. Скопируйте apps/server/.env.example в apps/server/.env.')

const { db, close } = createDb(config.DATABASE_URL, { max: 1 })
try {
  const [user] = await db
    .select({ id: users.id, login: users.login })
    .from(users)
    .where(and(eq(users.login, args.login.toLowerCase()), isNull(users.disabledAt)))
  if (!user) fail(`Действующего сотрудника с логином ${args.login} нет.`)
  const [task] = await db
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(args.task ? eq(tasks.id, args.task) : or(eq(tasks.authorId, user.id), eq(tasks.responsibleId, user.id)))
    .orderBy(desc(tasks.createdAt))
    .limit(1)
  if (!task) fail(args.task ? `Задачи ${args.task} нет.` : `У ${user.login} нет задач. Укажите --task <id задачи>.`)
  const result = await sendPushToUser(db, config, user.id, { title: 'Проверка перехода', body: task.title, url: urlFor(task.id) })
  console.log(`Задача: ${task.title} (${task.id})`)
  console.log(`Пуш: устройств ${result.sent}, снято устаревших подписок ${result.removed}, ошибок ${result.failed}.`)
  if (result.sent === 0) console.log('Ни одно устройство не получило пуш: включите уведомления на телефоне («Настройки») или проверьте ключи VAPID.')
} catch (error) {
  console.error('Не удалось отправить пуш:', (error as Error).message)
  process.exitCode = 1
} finally {
  await close()
}
