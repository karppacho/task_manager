import { promptInstall, useInstallMode } from './install'
import './pwa.css'

/** «Приложение на этом устройстве»: the browser's install dialog, or how to install by hand. Hidden once installed. */
export function InstallCard() {
  const mode = useInstallMode()
  if (mode === 'none') return null

  return (
    // The card of the question «Как установить приложение на телефон?» in «Помощь»: lit, never tapped («Установить приложение» opens
    // the browser's own dialog).
    <section className="card pwa-push" aria-labelledby="pwa-install-title" data-help="settings.install">
      <div className="pwa-push-head">
        <h2 id="pwa-install-title" className="pwa-push-title">
          Приложение на этом устройстве
        </h2>
        <span className="pwa-push-status tone-off">Не установлено</span>
      </div>

      {mode === 'prompt' && (
        <p className="pwa-push-hint">
          Значок «Задачи» появится на главном экране, приложение будет открываться без адресной строки браузера.
        </p>
      )}
      {mode === 'ios' && (
        <div className="pwa-push-hint">
          <p>На iPhone и iPad добавьте приложение на экран «Домой» через Safari:</p>
          <ol>
            <li>Откройте этот сайт в Safari.</li>
            <li>
              Нажмите <b>Поделиться</b> — квадрат со стрелкой вверх на панели браузера (обычно внизу экрана).
            </li>
            <li>Прокрутите список действий и выберите <b>На экран «Домой»</b>.</li>
            <li>Нажмите <b>Добавить</b> и запустите «Задачи» со значка на экране «Домой».</li>
          </ol>
          <p>Для уведомлений нужны iOS/iPadOS 16.4 или новее. В установленном приложении откройте «Настройки» → «Включить уведомления».</p>
        </div>
      )}
      {mode === 'menu' && (
        <div className="pwa-push-hint">
          <p>На Android добавьте приложение на главный экран через Chrome:</p>
          <ol>
            <li>Откройте этот сайт в Chrome.</li>
            <li>Откройте меню браузера (<b>⋮</b> справа от адреса) → <b>Установить и создать ярлык</b> → <b>Установить</b>.</li>
            <li>Подтвердите установку и запускайте «Задачи» со значка на главном экране.</li>
          </ol>
          <p>В других версиях пункт может называться <b>Установить приложение</b> или <b>Добавить на главный экран</b>.</p>
        </div>
      )}

      {mode === 'prompt' && (
        <div className="pwa-push-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void promptInstall()}>
            Установить приложение
          </button>
        </div>
      )}
    </section>
  )
}
