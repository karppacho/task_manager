import { useEffect, useState } from 'react'
import {
  NOTIFICATION_KIND_INFO,
  PUSH_MODE_LABELS,
  PUSH_MODES,
  pushModesFor,
  type NotificationKind,
  type NotificationPrefDto,
  type PushMode,
} from '@task-manager/shared/model'
import { DEMO } from '../api'
import { errorMessage } from '../api/errors'
import { useFeatures } from '../features'
import { telegramApi } from '../telegram/api'
import '../telegram/telegram.css'
import { notificationSource } from './source'
import './notifications.css'

// What the «Помощь» tours point at here (help/tours/other.ts): the name of a kind that cannot be switched off («отключить нельзя»),
// the choice of one that can (the examples of the answers), and the Telegram choice of the first. A row of a phone is as tall as
// three controls: only a part of it is lit, and only of one row — no list of eighteen is.
const REQUIRED_NAME = { anchor: 'settings.row-required' }
const OPTIONAL_SELECT = { anchor: 'settings.row-optional' }
const TELEGRAM_FIELD = { anchor: 'settings.row-telegram' }

/** «Что присылать»: per kind Сразу / Сводкой в 18:00 / Не присылать, by push and (when the server has the bot) by Telegram. The feed always gets everything. */
export function NotificationPrefs({ isOwner }: { isOwner: boolean }) {
  const [prefs, setPrefs] = useState<NotificationPrefDto[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const telegram = useFeatures().telegram !== null
  const [linked, setLinked] = useState(true)

  useEffect(() => {
    notificationSource.prefs().then(
      (rows) => setPrefs(rows.filter((row) => isOwner || !NOTIFICATION_KIND_INFO[row.kind].ownerOnly)),
      (e: unknown) => setError(`Не удалось загрузить настройки. ${errorMessage(e)}`),
    )
  }, [isOwner])

  // Whether a chat is linked decides only the hint: the choice is kept either way.
  useEffect(() => {
    if (telegram) telegramApi.status().then((status) => setLinked(status.linked), () => undefined)
  }, [telegram])

  async function change(kind: NotificationKind, patch: { push?: PushMode; telegram?: PushMode }) {
    const before = prefs
    setPrefs((current) => current?.map((row) => (row.kind === kind ? { ...row, ...patch } : row)) ?? null)
    setError(null)
    try {
      await notificationSource.setPref({ kind, ...patch })
    } catch (e) {
      setPrefs(before)
      setError(`Не сохранилось. ${errorMessage(e)}`)
    }
  }

  return (
    <section className="card prefs" aria-labelledby="prefs-title">
      <div className="prefs-head" data-help="settings.prefs">
        <h2 id="prefs-title" className="pwa-push-title">
          {telegram ? 'Что присылать пушем и в Telegram' : 'Что присылать пушем'}
        </h2>
        <p className="prefs-hint">
          В колокольчике видно всё. Здесь — что приходит на телефон: сразу, одной сводкой в 18:00 или никак. То, что
          касается новых задач и сроков, отключить нельзя.
          {telegram && ' В Telegram по умолчанию ничего не приходит: включите нужные виды (отключить можно любой).'}
          {DEMO && ' В тестовой версии настройки только для просмотра.'}
        </p>
        {telegram && !linked && (
          <p className="prefs-hint">Telegram пока не подключён: сделайте это в своей карточке (своё имя внизу меню) — выбор ниже сохранится.</p>
        )}
      </div>
      {error && (
        <p className="error-note" role="alert">
          {error}
        </p>
      )}
      {prefs === null && !error && <p className="prefs-hint">Загрузка…</p>}
      {prefs && (
        <ul className="prefs-list">
          {prefs.map(({ kind, push, telegram: telegramMode }) => {
            const info = NOTIFICATION_KIND_INFO[kind]
            const pushSelect = (
              <select
                id={`pref-${kind}`}
                className="input prefs-select"
                data-help={kind === 'mention' ? OPTIONAL_SELECT.anchor : undefined}
                value={push}
                disabled={DEMO}
                onChange={(e) => void change(kind, { push: e.target.value as PushMode })}
              >
                {pushModesFor(kind).map((mode) => (
                  <option key={mode} value={mode}>
                    {PUSH_MODE_LABELS[mode]}
                  </option>
                ))}
              </select>
            )
            return (
              <li key={kind} className={telegram ? 'prefs-row prefs-row-tg' : 'prefs-row'}>
                <label className="prefs-label" htmlFor={`pref-${kind}`} data-help={kind === 'assigned' ? REQUIRED_NAME.anchor : undefined}>
                  <span className="prefs-name">{info.label}</span>
                  <span className="prefs-sub">
                    {info.hint}
                    {info.required && ' · отключить нельзя'}
                    {telegram && info.ownerOnly && ' · в Telegram — только просрочка и завершение'}
                  </span>
                </label>
                {telegram ? (
                  <>
                    <div className="prefs-field">
                      <span className="prefs-channel">Пуш</span>
                      {pushSelect}
                    </div>
                    <div className="prefs-field" data-help={kind === 'assigned' ? TELEGRAM_FIELD.anchor : undefined}>
                      <label className="prefs-channel" htmlFor={`pref-tg-${kind}`}>
                        Telegram
                      </label>
                      <select
                        id={`pref-tg-${kind}`}
                        className="input prefs-select"
                        value={telegramMode}
                        disabled={DEMO}
                        onChange={(e) => void change(kind, { telegram: e.target.value as PushMode })}
                      >
                        {PUSH_MODES.map((mode) => (
                          <option key={mode} value={mode}>
                            {PUSH_MODE_LABELS[mode]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </>
                ) : (
                  pushSelect
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
