import { groupChatApi } from '../api/server'
import { ErrorNote, useAction } from '../components/ui'
import { openAppLink } from '../urlState'

export function WriteButton({ userId, onClose, label }: { userId: string; onClose?: () => void; label?: string }) {
  const action = useAction()
  return <div className="card-write">
    <button type="button" className="btn btn-primary" aria-label={label} disabled={action.busy}
      onClick={() => void action.run(async () => {
        const chat = await groupChatApi.direct(userId)
        onClose?.()
        openAppLink(`/?chat=${chat.id}`)
      })}>{action.busy ? 'Открываем…' : 'Написать'}</button>
    <ErrorNote error={action.error} />
  </div>
}
