// CLI: npm run load:run -w apps/server -- --base http://127.0.0.1:3312 [--clients 10] [--seconds 60] [--owner owner] [--server-pid <PID>] [--out файл.json] [--full]
// Clients that behave like the web app against a running server on a seeded database (load:seed); the table goes to the console,
// the same numbers to a JSON file. Without --full: at most 10 clients and 60 seconds. Details: docs/load-testing.md.
import { fullModeWarning, parseRunArgs, RUN_USAGE, UsageError } from './args'
import { renderRun, reportPath, writeReport } from './report'
import { runLoad, StartError } from './runner'

async function main(): Promise<void> {
  let args: ReturnType<typeof parseRunArgs>
  try {
    args = parseRunArgs(process.argv.slice(2))
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(`${error.message}\n${RUN_USAGE}`)
    process.exitCode = 1
    return
  }
  if (args.full) console.warn(fullModeWarning('run'))
  try {
    const report = await runLoad({
      base: args.base,
      owner: args.owner,
      clients: args.clients,
      seconds: args.seconds,
      serverPid: args.serverPid,
      log: (line) => console.log(line),
    })
    console.log('')
    console.log(renderRun(report))
    const file = reportPath(args.out, 'run')
    writeReport(file, report)
    console.log(`\nТо же в JSON: ${file}`)
  } catch (error) {
    console.error(error instanceof StartError || error instanceof UsageError ? error.message : `Нагрузка не удалась: ${(error as Error).stack ?? error}`)
    process.exitCode = 1
  }
}

await main()
