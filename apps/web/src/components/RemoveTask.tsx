import { useEffect, useRef, useState } from 'react'
import { TASK_STATUS_LABELS, type Task, type TaskRemovalPreviewDto } from '@task-manager/shared/model'
import { serverApi } from '../api'
import { ApiRequestError } from '../api/http'
import { invalidateContent } from '../personalData'
import { ErrorNote, Sheet } from './ui'

/** The author reviews the exact server composition; done tasks use the same flow without reopening. */
export function RemoveTask({ task, onClose, onRemoved }: { task: Task; onClose: () => void; onRemoved: () => void }) {
  const [preview, setPreview] = useState<TaskRemovalPreviewDto | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  useEffect(() => {
    let current = true
    setPreview(null); setError(null)
    serverApi.removalPreview(task.id).then((next) => { if (current) setPreview(next) }, (caught: unknown) => { if (current) setError(caught) })
    return () => { current = false }
  }, [task.id, attempt])
  const remove = async () => {
    if (!preview || sending.current) return
    sending.current = true; setBusy(true); setError(null)
    try {
      const receipt = await serverApi.removeTask(task.id, preview.previewToken)
      invalidateContent(receipt.removedTaskIds, true)
      onRemoved()
    } catch (caught) {
      if (caught instanceof ApiRequestError && (caught.code === 'stale_preview' || caught.code === 'foreign_subtasks')) setPreview(null)
      setError(caught)
    } finally { sending.current = false; setBusy(false) }
  }
  return (
    <Sheet title="Удалить задачу навсегда?" onClose={onClose}>
      <p className="removal-title">«{task.title}»</p>
      <p>Задача, её переписка и файлы будут удалены без возможности восстановления.</p>
      {preview ? (
        <section className="panel-section">
          <h3 className="mono-label">Будет удалено: {preview.tasks.length}</h3>
          <ul className="removal-composition">
            {[...preview.tasks].sort((a, b) => Number(b.id === task.id) - Number(a.id === task.id)).map((item) => (
              <li key={item.id}><span>{item.title}</span><small className="muted">{item.id === task.id ? 'Задача' : 'Подзадача'} · {TASK_STATUS_LABELS[item.status]}</small></li>
            ))}
          </ul>
        </section>
      ) : !error && <p className="muted">Проверяем задачу и все подзадачи…</p>}
      <p>Все награды и штрафы этих задач будут исключены из рейтинга всех связанных сотрудников, в том числе за прошлые недели и месяцы. Дополнительного штрафа за удаление нет. Уже опубликованная «Пятёрка недели» сохранится.</p>
      <ErrorNote error={error} />
      <div className="panel-actions">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>Оставить задачу</button>
        {error != null && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setAttempt((n) => n + 1)}>Проверить заново</button>}
        <button type="button" className="btn btn-danger" disabled={!preview || busy} onClick={() => void remove()}>{busy ? 'Удаляем…' : 'Удалить навсегда'}</button>
      </div>
    </Sheet>
  )
}
