// CLI: npm run load:seed -w apps/server -- [--tasks 10000] [--people 100] [--months 12] [--full]
// Fills an empty database (after migrate and seed) with a company for the load commands: the owner, ~100 employees in a tree of
// departments and offices with a session each (cookie tok-<login>), and a year of tasks with chats. DATABASE_URL is required and
// only tasks_check_q* / tasks_load* databases are accepted. Details: docs/load-testing.md.
import { createDb } from '../../db/client'
import { fullModeWarning, loadDatabaseName, parseSeedArgs, SEED_USAGE, UsageError } from './args'
import { sessionToken, seedLoadData } from './seed-data'

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL
  let database: string
  let args: ReturnType<typeof parseSeedArgs>
  try {
    args = parseSeedArgs(process.argv.slice(2))
    database = loadDatabaseName(url)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(`${error.message}\n${SEED_USAGE}`)
    process.exitCode = 1
    return
  }
  if (args.full) console.warn(fullModeWarning('seed'))
  console.log(`База: ${database}. Посев: ${args.tasks} задач за ${args.months} мес., ${args.people} сотрудников (и собственник).`)

  const { db, close } = createDb(url!, { max: 2 })
  try {
    const summary = await seedLoadData(db, { ...args, log: (line) => console.log(line) })
    console.log('')
    console.log('Создано:')
    console.log(`  людей          ${summary.users} (собственник, ${summary.directors} директоров, ${summary.managers} руководителей, ${summary.employees} рядовых)`)
    console.log(`  сеансов        ${summary.sessions} (cookie tm_session=tok-<логин>), отделов в базе ${summary.units}, офисов ${summary.offices}`)
    console.log(`  задач          ${summary.tasks}: открытых ${summary.openTasks}, завершённых ${summary.doneTasks}, подзадач ${summary.subtasks}, горящих открытых ${summary.hotTasks}`)
    console.log(`  сообщений      ${summary.messages} (в чатах задач), отметок о прочтении ${summary.readMarkers}`)
    console.log(`  соисполнителей ${summary.coexecutors}, пунктов чек-листов ${summary.checklistItems}`)
    console.log('')
    console.log('Логины (вход без пароля: cookie tm_session=tok-<логин>):')
    console.log(`  собственник    ${summary.logins.owner}  (${sessionToken(summary.logins.owner)})`)
    console.log(`  директор       ${summary.logins.director}  (${sessionToken(summary.logins.director)})`)
    console.log(`  рядовой        ${summary.logins.employee}  (${sessionToken(summary.logins.employee)})`)
    console.log('')
    console.log(
      `Время: ${summary.seconds.total} с (план ${summary.seconds.plan} с, запись ${summary.seconds.insert} с, статистика таблиц ${summary.seconds.analyze} с).`,
    )
  } catch (error) {
    console.error(error instanceof UsageError ? error.message : `Посев не удался: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    await close()
  }
}

await main()
