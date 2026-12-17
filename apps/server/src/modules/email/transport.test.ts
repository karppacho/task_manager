import nodemailer from 'nodemailer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../config'
import { createEmailTransport } from './transport'

afterEach(() => vi.restoreAllMocks())

describe('Nodemailer SMTP adapter without external delivery', () => {
  const settings = { NODE_ENV: 'test', SMTP_HOST: 'smtp.example.test', SMTP_FROM: 'sender@example.test' }
  const message = { to: 'recipient@example.test', subject: 'Subject', text: 'private token in a fragment' }

  function smtp(accepted = true) {
    const sendMail = vi.fn().mockResolvedValue({ accepted: accepted ? ['recipient@example.test'] : [], rejected: accepted ? [] : ['recipient@example.test'] })
    const create = vi.spyOn(nodemailer, 'createTransport').mockReturnValue({ sendMail } as unknown as ReturnType<typeof nodemailer.createTransport>)
    return { create, sendMail }
  }

  it('does not construct or contact SMTP for absent/incomplete settings', () => {
    const { create } = smtp()
    for (const config of [loadConfig({ NODE_ENV: 'test' }), loadConfig({ ...settings, SMTP_FROM: undefined }), loadConfig({ ...settings, SMTP_USER: 'user' })]) {
      expect(createEmailTransport(config)).toBeNull()
    }
    expect(create).not.toHaveBeenCalled()
  })

  it('uses required STARTTLS587, strict certificate checking, disabled file/URL access and bounded timeouts', async () => {
    const { create, sendMail } = smtp()
    const transport = createEmailTransport(loadConfig({ ...settings, SMTP_USER: 'user', SMTP_PASSWORD: 'secret' }))!
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.test', port: 587, secure: false, requireTLS: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' }, auth: { user: 'user', pass: 'secret' },
      disableFileAccess: true, disableUrlAccess: true, logger: false, debug: false,
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000, dnsTimeout: 10_000,
    }))
    await transport.send(message)
    expect(sendMail).toHaveBeenCalledWith({ from: 'sender@example.test', ...message })
  })

  it('uses immediate TLS465 and permits an explicitly configured secure mode', () => {
    const { create } = smtp()
    createEmailTransport(loadConfig({ ...settings, SMTP_PORT: '465' }))
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ port: 465, secure: true }))
    createEmailTransport(loadConfig({ ...settings, SMTP_PORT: '2465', SMTP_SECURE: 'true' }))
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ port: 2465, secure: true }))
  })

  it('allows an authenticated relay only when both auth settings exist, or a relay with neither', () => {
    const { create } = smtp()
    createEmailTransport(loadConfig(settings))
    expect(create.mock.calls[0]![0]).not.toHaveProperty('auth')
    expect(createEmailTransport(loadConfig({ ...settings, SMTP_PASSWORD: 'secret' }))).toBeNull()
  })

  it('does not report success when SMTP rejects the recipient or throws', async () => {
    const { sendMail } = smtp(false)
    const transport = createEmailTransport(loadConfig(settings))!
    await expect(transport.send(message)).rejects.toThrow('SMTP did not accept')
    sendMail.mockRejectedValueOnce(new Error('SMTP failed'))
    await expect(transport.send(message)).rejects.toThrow('SMTP failed')
  })
})
