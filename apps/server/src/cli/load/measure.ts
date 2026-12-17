// CLI: npm run load:measure -w apps/server -- --base http://127.0.0.1:3312 [--login owner --login emp001] [--runs 20] [--out файл.json]
// The size (as it is and gzipped) and the time (p50, p95 of --runs requests in a row) of /api/workspace, /api/chats/unread and
// /api/notifications/unread for each login: the main «before» and «after» of the optimization. Details: docs/load-testing.md.
import { MEASURE_USAGE, parseMeasureArgs, UsageError } from './args'
import { measure } from './measurer'
import { EMPLOYEE_LOGIN, OWNER_LOGIN } from './plan'
import { renderMeasure, reportPath, writeReport } from './report'

async function main(): Promise<void> {
  let args: ReturnType<typeof parseMeasureArgs>
  try {
    args = parseMeasureArgs(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(`${error.message}\n${MEASURE_USAGE}`)
    process.exitCode = 1
    return
  }
  // Without --login: the owner and the first employee of the seed.
  const logins = args.logins.length > 0 ? args.logins : [OWNER_LOGIN, EMPLOYEE_LOGIN]
  try {
    const report = await measure({ base: args.base, logins, runs: args.runs, log: (line) => console.log(line) })
    console.log('')
    console.log(renderMeasure(report))
    const file = reportPath(args.out, 'measure')
    writeReport(file, report)
    console.log(`\nТо же в JSON: ${file}`)
    if (report.people.some((person) => person.endpoints.some((endpoint) => endpoint.status === 401))) {
      console.log('Ответ 401: сеанса tok-<логин> нет в базе — база посеяна не load:seed или логин другой.')
      process.exitCode = 1
    }
  } catch (error) {
    console.error(`Замер не удался: ${(error as Error).message}`)
    process.exitCode = 1
  }
}

await main()
