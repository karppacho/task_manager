import { errorMessage } from '../api/errors'

/** «Показать ещё» under the finished tasks of the list and of the board: the next page of the archive («Долг» 16). */
export interface MoreFinished {
  loading: boolean
  /** The last page did not come: the button asks again. */
  error: unknown
  onMore: () => void
}

export function MoreButton({ more, className }: { more: MoreFinished; className: string }) {
  return (
    <div className={className}>
      {more.error != null && (
        <p className="error-note" role="alert">
          Не удалось загрузить завершённые задачи. {errorMessage(more.error)}
        </p>
      )}
      <button type="button" className="btn btn-secondary" disabled={more.loading} onClick={more.onMore}>
        {more.loading ? 'Загружаю…' : 'Показать ещё'}
      </button>
    </div>
  )
}
