import { useEffect, useState } from 'react'
import type { AiConnectionDto } from '@task-manager/shared/model'
import { DEMO } from '../api'
import { aiApi } from '../api/server'
import { ErrorNote, formatMoment, useAction } from '../components/ui'
import './ai-connections.css'

/**
 * What a «Помощь» tour points at: the block, once its list is in. Lit before that it would be the size of its heading and grow past
 * the edge of the screen under the frame (the tour scrolls to it once).
 */
const BLOCK = { anchor: 'profile.ai' }

/** «Подключённые нейросети» in one's own card: assistants connected over MCP, with «Отключить». */
export function AiConnections() {
  const [connections, setConnections] = useState<AiConnectionDto[] | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const action = useAction()

  async function reload() {
    try {
      setConnections(await aiApi.connections())
      setLoadError(null)
    } catch (error) {
      setLoadError(error)
    }
  }

  useEffect(() => {
    if (!DEMO) void reload()
  }, [])

  if (DEMO) return null

  function disconnect(connection: AiConnectionDto) {
    if (!window.confirm(`Отключить «${connection.clientName}»? Нейросеть сразу потеряет доступ к вашим задачам.`)) return
    void action.run(async () => {
      await aiApi.disconnect(connection.id)
      await reload()
    })
  }

  return (
    <section className="panel-section ai-connections" data-help={connections || loadError ? BLOCK.anchor : undefined}>
      <h3 className="card-subtitle">Подключённые нейросети</h3>
      {loadError ? <ErrorNote error={loadError} /> : null}
      {connections && connections.length === 0 && (
        <p className="muted">
          Пока ничего не подключено. В Claude: Настройки → Коннекторы → Добавить свой коннектор → адрес{' '}
          <code className="ai-url">{window.location.origin}/mcp</code>
        </p>
      )}
      {connections && connections.length > 0 && (
        <ul className="ai-list">
          {connections.map((connection) => (
            <li key={connection.id} className="ai-item">
              <div className="ai-info">
                <span className="ai-name">{connection.clientName}</span>
                <span className="muted">
                  подключено {formatMoment(connection.createdAt)}
                  {' · '}
                  {connection.lastUsedAt ? `последний раз ${formatMoment(connection.lastUsedAt)}` : 'ещё не использовалось'}
                </span>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" disabled={action.busy} onClick={() => disconnect(connection)}>
                Отключить
              </button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={action.error} />
    </section>
  )
}
