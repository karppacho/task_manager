// CLI: npm run mcp:token -w apps/server -- <login>
// Issues a long-lived (1 year) MCP access token for one person and prints it. For clients that cannot do OAuth,
// e.g. Claude Code: claude mcp add --transport http task-manager <PUBLIC_URL>/mcp --header "Authorization: Bearer <token>"
import { loadConfig } from '../config'
import { createDb } from '../db/client'
import { issueConsoleToken } from './oauth-store'

const login = process.argv[2]
if (!login || login.startsWith('-')) {
  console.error('Использование: npm run mcp:token -w apps/server -- <логин>')
  process.exit(1)
}
const config = loadConfig()
if (!config.DATABASE_URL) {
  console.error('DATABASE_URL не задан. Скопируйте apps/server/.env.example в apps/server/.env.')
  process.exit(1)
}

const { db, close } = createDb(config.DATABASE_URL, { max: 1 })
try {
  const issued = await issueConsoleToken(db, login)
  if (!issued) {
    console.error(`Активного сотрудника с логином «${login}» нет.`)
    process.exit(1)
  }
  const { user, tokens } = issued
  const url = `${config.PUBLIC_URL.replace(/\/+$/, '')}/mcp`
  console.log(`Токен для ${user.firstName} ${user.lastName} (${user.login}), действует 1 год. Показан один раз, в базе хранится только его хэш.\n`)
  console.log(tokens.accessToken)
  console.log(`\nClaude Code:\n  claude mcp add --transport http task-manager ${url} --header "Authorization: Bearer ${tokens.accessToken}"`)
  console.log('\nОтозвать: человек отключает «Task manager» в своей карточке → «Подключённые нейросети» («Токен из консоли»).')
} finally {
  await close()
}
