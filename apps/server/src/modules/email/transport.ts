import nodemailer from 'nodemailer'
import type { Config } from '../../config'

/** Injected by tests; production only uses the SMTP adapter below. Never log its input or exceptions. */
export interface EmailTransport {
  send(message: { to: string; subject: string; text: string }): Promise<void>
}

/** No implicit local SMTP, no network during app startup, and no successful stub when SMTP is absent. */
export function createEmailTransport(config: Config): EmailTransport | null {
  if (!config.SMTP_HOST || !config.SMTP_FROM || Boolean(config.SMTP_USER) !== Boolean(config.SMTP_PASSWORD)) return null
  const secure = config.SMTP_SECURE ?? config.SMTP_PORT === 465
  const transporter = nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure,
    requireTLS: true,
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    ...(config.SMTP_USER && config.SMTP_PASSWORD ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } } : {}),
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    dnsTimeout: 10_000,
  })
  return {
    async send(message) {
      const result = await transporter.sendMail({ from: config.SMTP_FROM, ...message })
      if (result.rejected?.length || !result.accepted?.length) throw new Error('SMTP did not accept the message')
    },
  }
}
