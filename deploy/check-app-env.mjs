// Validate the real application schema before migrations, without opening a database.
// Node 24 strips the types in config.ts; no application startup is imported here.
import { ConfigSchema, productionProblems } from '../apps/server/src/config.ts'

const parsed = ConfigSchema.safeParse(process.env)
if (!parsed.success) {
  // Never include rejected values: URLs and settings may contain credentials.
  const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'configuration')))]
  console.error('FAIL: invalid application settings: ' + names.join(', '))
  process.exitCode = 1
} else {
  const problems = productionProblems(parsed.data)
  if (problems.length > 0) {
    console.error('FAIL: application is not ready for production:\n- ' + problems.join('\n- '))
    process.exitCode = 1
  }
}
