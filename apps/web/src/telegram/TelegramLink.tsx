import { useCallback, useEffect, useState } from 'react'
import type { TelegramLinkDto, TelegramStatusDto } from '@task-manager/shared/model'
import { ErrorNote, formatMoment, useAction } from '../components/ui'
import { telegramApi } from './api'
import './telegram.css'

/** How often a pending link asks whether the bot has seen the code. */
const POLL_MS = 3_000

/**
 * What a «Помощь» tour points at: the block, once its status is in (or has failed). Lit before that it would be the size of its
 * heading and grow past the edge of the screen under the frame (the tour scrolls to it once).
 */
const BLOCK = { anchor: 'profile.telegram' }

/**
 * «Telegram» in one's own card: link a chat through the bot, send a test message, unlink. Shown only when
 * the server has the bot (useFeatures().telegram). The link opens the bot with a one-time code; this block notices
 * by itself when the bot has taken it.
 */
export function TelegramLink({ botUsername }: { botUsername: string }) {
  const [status, setStatus] = useState<TelegramStatusDto | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [pending, setPending] = useState<TelegramLinkDto | null>(null)
  const [tested, setTested] = useState(false)
  const action = useAction()

  const reload = useCallback(async () => {
    try {
      setStatus(await telegramApi.status())
      setLoadError(null)
    } catch (error) {
      setLoadError(error)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  // While a code is waiting, ask now and then; the code expires on its own.
  useEffect(() => {
    if (!pending || status?.linked) return
    const timer = window.setInterval(() => {
      if (Date.parse(pending.expiresAt) <= Date.now()) setPending(null)
      else void reload()
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [pending, status?.linked, reload])

  useEffect(() => {
    if (status?.linked) setPending(null)
  }, [status?.linked])

  function connect() {
    setTested(false)
    void action.run(async () => {
      setPending(await telegramApi.link())
      await reload()
    })
  }

  function sendTest() {
    setTested(false)
    void action
      .run(async () => {
        await telegramApi.test()
        setTested(true)
      })
      // A bot blocked in the chat loses its link on the server: the card should say «not linked».
      .then((sent) => (sent ? undefined : reload()))
  }

  function disconnect() {
    if (!window.confirm('Отключить Telegram? Уведомления в него перестанут приходить.')) return
    setTested(false)
    void action.run(async () => {
      await telegramApi.unlink()
      await reload()
    })
  }

  return (
    <section className="panel-section telegram-link" data-help={status || loadError ? BLOCK.anchor : undefined}>
      <h3 className="card-subtitle">Telegram</h3>
      {loadError ? <ErrorNote error={loadError} /> : null}
      {status?.bot?.online === false && (
        <p className="form-notice">
          Бот сейчас без связи с Telegram{status.bot.since ? ` (с ${formatMoment(status.bot.since)})` : ''}. Уведомления придут, когда связь вернётся.
        </p>
      )}
      {status && !status.linked && (
        <>
          <p className="muted">
            Бот пришлёт уведомления туда, где удобно. Что именно и когда — в настройках уведомлений, колонка Telegram; пока там «Не присылать», ничего не придёт.
          </p>
          {pending ? (
            <>
              <p className="muted">Откройте бота и нажмите «Запустить» (Start). Ссылка действует 10 минут, воспользоваться ею можно один раз.</p>
              <div className="telegram-actions">
                <a className="btn btn-primary" href={pending.url} target="_blank" rel="noreferrer">
                  Открыть @{botUsername}
                </a>
                <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={connect}>
                  Новая ссылка
                </button>
              </div>
            </>
          ) : (
            <div className="telegram-actions">
              <button type="button" className="btn btn-primary" disabled={action.busy} onClick={connect}>
                Подключить Telegram
              </button>
            </div>
          )}
        </>
      )}
      {status?.linked && (
        <>
          <p className="muted">
            Подключено{status.linkedAt ? `, с ${formatMoment(status.linkedAt)}` : ''}. Что присылать — в настройках уведомлений, колонка Telegram.
          </p>
          <div className="telegram-actions">
            <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={sendTest}>
              Прислать тестовое
            </button>
            <button type="button" className="btn btn-secondary" disabled={action.busy} onClick={disconnect}>
              Отключить
            </button>
          </div>
          {tested && <p className="muted">Отправлено: проверьте Telegram.</p>}
        </>
      )}
      <ErrorNote error={action.error} />
    </section>
  )
}
