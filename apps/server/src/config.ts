import { z } from 'zod'

/** Every variable the server reads; `.env.example` documents each one (app.test.ts checks). */
export const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url().optional(),
  /** Where people open the app; invite links are built from it. */
  PUBLIC_URL: z.url().default('http://localhost:5173'),
  /** base64 of 32 random bytes; encrypts TOTP secrets at rest. Required once users exist. */
  TOTP_ENCRYPTION_KEY: z.string().min(1).optional(),
  /** Optional recovery-email SMTP; absent or incomplete settings disable sending. */
  SMTP_HOST: z.string().trim().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.stringbool().optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD: z.string().min(1).optional(),
  SMTP_FROM: z.email().optional(),
  /** Web push (VAPID). Without both keys push is off and /api/push/public-key returns null. */
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  /** Contact in the VAPID token, mailto: or https:. Defaults to PUBLIC_URL; Apple rejects made-up ones (*.local). */
  VAPID_SUBJECT: z.string().min(1).optional(),
  /** Where task files live: a local folder (dev, a mounted volume) or S3-compatible storage (production). */
  FILE_STORAGE: z.enum(['local', 's3']).default('local'),
  FILE_STORAGE_DIR: z.string().min(1).default('./storage'),
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().min(1).default('ru-central1'),
  S3_BUCKET: z.string().min(1).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** Absolute path to the built web app (apps/web/dist); served at / when set. */
  WEB_DIST: z.string().min(1).optional(),
  /** Changes one person may make through AI assistants per minute (MCP); reads are not limited. */
  MCP_WRITE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  /**
   * Hosts `attach_file` (ChatGPT) may download a file from: comma separated, `*.domain` stands for any subdomain.
   * Only https. The default is the file domain of OpenAI (docs: files.oaiusercontent.com); another host is refused.
   */
  MCP_FILE_HOSTS: z.string().min(1).default('*.oaiusercontent.com'),
  /**
   * Telegram bot: on only when both are set. The username builds the link t.me/<bot>?start=<code> without
   * asking Telegram, so the server starts even when Telegram does not answer.
   */
  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TELEGRAM_BOT_USERNAME: z.string().min(1).optional(),
  /** Bot API address; from a Russian server Telegram may not answer, then a proxy abroad goes here (PM 29.10). */
  TELEGRAM_API_URL: z.url().default('https://api.telegram.org'),
  /**
   * A forward proxy for the bot's requests. On the stand it is Happ's local one, `http://127.0.0.1:10809`; on the
   * production server a proxy abroad if Telegram does not answer (or TELEGRAM_API_URL with a reverse proxy instead).
   * Only http: or https:, Node's own proxy support has no SOCKS.
   */
  TELEGRAM_PROXY_URL: z
    .url({ protocol: /^https?$/, error: 'TELEGRAM_PROXY_URL must be an http:// or https:// proxy (SOCKS is not supported)' })
    .optional(),
  /** '1' makes this process read the bot's messages (long polling); Telegram answers 409 to a second reader. */
  TELEGRAM_POLLING: z.stringbool().default(false),
  /**
   * '1' turns on «Показать» in «Помощь» and the first-entry overview (wave D): the welcome at a first sign-in, its progress on the
   * server. Off: «Помощь» is text only.
   */
  HELP_TOURS: z.stringbool().default(false),
})

export type Config = z.infer<typeof ConfigSchema>

/** The bot when Telegram is on — both the token and the username are set — else null. */
export function telegramBot(config: Config): { token: string; username: string } | null {
  if (!config.TELEGRAM_BOT_TOKEN || !config.TELEGRAM_BOT_USERNAME) return null
  return { token: config.TELEGRAM_BOT_TOKEN, username: config.TELEGRAM_BOT_USERNAME }
}

/** Fails fast on a bad environment instead of starting half-configured. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env)
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`)
  }
  return parsed.data
}

/** What FILE_STORAGE=s3 lacks: the bucket and both keys (the endpoint may be left to the AWS default). */
export function missingS3Settings(config: Config): string[] {
  const { S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = config
  return Object.entries({ S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY })
    .filter(([, value]) => !value)
    .map(([name]) => name)
}

/**
 * What a production server cannot do without. Missing, it would still start and fail later: no API at all,
 * login breaking at the first attempt, invite and AI links pointing at localhost, file routes failing to load.
 * main.ts refuses to start.
 */
export function productionProblems(config: Config): string[] {
  if (config.NODE_ENV !== 'production') return []
  const problems: string[] = []
  if (!config.DATABASE_URL) problems.push('DATABASE_URL is not set')
  if (!config.TOTP_ENCRYPTION_KEY) problems.push('TOTP_ENCRYPTION_KEY is not set')
  if (!config.PUBLIC_URL.startsWith('https://')) problems.push('PUBLIC_URL must be the https address people open')
  const s3 = config.FILE_STORAGE === 's3' ? missingS3Settings(config) : []
  if (s3.length > 0) problems.push(`FILE_STORAGE=s3 needs ${s3.join(', ')}`)
  return problems
}
