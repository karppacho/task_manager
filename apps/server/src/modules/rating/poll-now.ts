// CLI: npm run rating:poll-now -w apps/server [-- --reopen]
// Opens this week's colleague poll right away (for the demo): same code path as Wednesday 12:00, without the
// time check. Once per week. Pushes go out with the running server's next tick.
// --reopen: this week's poll was already closed (the top five ran): may reopen it before any publication, keeping votes.
import { sql } from 'drizzle-orm'
import { createDb } from '../../db/client'
import { ChatService } from '../chats/service'
import { lockStructure } from '../org/locks'
import { openPoll, reopenPoll } from './poll'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set. Copy apps/server/.env.example to apps/server/.env or export it.')
  process.exit(1)
}
const reopen = process.argv.includes('--reopen')
const { db, close } = createDb(url, { max: 1 })
try {
  const message = await db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    // The same lock key as the scheduler: never both at once.
    await tx.execute(sql`select pg_advisory_xact_lock(7305001)`)
    if (reopen) {
      return (await reopenPoll(tx, new Date()))
        ? 'Опрос этой недели открыт повторно. Поданные голоса сохранены.'
        : 'Повторное открытие недоступно. Опубликованные итоги сохраняются.'
    }
    const result = await openPoll(tx, new Date(), new ChatService(db), { force: true })
    return result.opened
      ? `Опрос коллег открыт, сообщение в общем чате, уведомлений: ${result.notified.length}.`
      : 'Опрос на этой неделе уже есть.'
  })
  console.log(message)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await close()
}
