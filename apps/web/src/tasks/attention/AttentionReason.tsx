import type { TaskAttentionDto } from '@task-manager/shared/model'
import { fullName, type Lookup } from '../../workspace'
import { attentionReason, relativeAttentionTime, type AttentionEntry } from './model'

export function AttentionEventText({ event, lookup }: { event: TaskAttentionDto; lookup?: Lookup }) {
  const actor = event.actorId ? lookup?.users.get(event.actorId) : undefined
  return <><span className="attention-message">{attentionReason(event)}</span><span className="attention-meta">{actor ? fullName(actor) : 'Участник задачи'} · <time dateTime={event.at}>{relativeAttentionTime(event.at)}</time></span></>
}

export function AttentionReason({ entry, lookup }: { entry?: AttentionEntry; lookup?: Lookup }) {
  if (!entry) return null
  return <div className="attention-reason"><span className="attention-dot" aria-label="Новое событие" /><span className="attention-copy"><AttentionEventText event={entry.latest} lookup={lookup} />{entry.unseenCount > 1 && <span className="attention-more"> · ещё {entry.unseenCount - 1}</span>}</span></div>
}
