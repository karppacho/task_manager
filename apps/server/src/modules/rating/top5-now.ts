// CLI: npm run rating:top5-now -w apps/server [-- --force]
// Posts the top five of the current week right away (for the demo): same code path as the Friday 16:00
// step, without the time check. A previously published week stays frozen. Pushes go out with the running server's next tick.
import { sql } from 'drizzle-orm'
import { createDb } from '../../db/client'
import { ChatService } from '../chats/service'
import { lockStructure } from '../org/locks'
import { postTopFive } from './topfive'

const url = process.env.DATABASE_URL
if (!url) {
  console.error('DATABASE_URL is not set. Copy apps/server/.env.example to apps/server/.env or export it.')
  process.exit(1)
}
const force = process.argv.includes('--force')
const { db, close } = createDb(url, { max: 1 })
try {
  const result = await db.transaction(async (tx) => {
    await lockStructure(tx, 'read')
    // The same lock key as the scheduler: never both at once.
    await tx.execute(sql`select pg_advisory_xact_lock(7305001)`)
    return postTopFive(tx, new Date(), new ChatService(db), { force })
  })
  console.log(
    result.posted
      ? `Пятёрка недели опубликована в общем чате, уведомлений: ${result.notified.length}.`
      : 'Ничего не опубликовано: итоги уже опубликованы либо нет баллов и голосов.',
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await close()
}
