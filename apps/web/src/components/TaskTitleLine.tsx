import type { ReactNode } from 'react'
import type { Task } from '@task-manager/shared/model'
import { ChatIcon } from './TaskParts'
import './task-title-line.css'

export interface TaskDiscussionLinks {
  unread: Readonly<Record<string, number>>
  open: (taskId: string) => void
}

export function TaskTitleLine({ task, discussion, children }: {
  task: Pick<Task, 'id' | 'title'>
  discussion?: TaskDiscussionLinks
  children: ReactNode
}) {
  const count = discussion?.unread[task.id] ?? 0
  return (
    <div className="task-title-line">
      {children}
      {discussion && count > 0 && (
        <button
          type="button"
          className="task-unread-count"
          aria-label={`${task.title}. Непрочитанных сообщений: ${count}. Открыть обсуждение`}
          title={`Непрочитанных сообщений: ${count}`}
          onClick={() => discussion.open(task.id)}
        >
          <ChatIcon size={16} />
          <span>{count > 99 ? '99+' : count}</span>
        </button>
      )}
    </div>
  )
}

export function TaskCommentTotal({ count }: { count: number }) {
  return <span className="comments task-comment-total" role="img" aria-label={`Всего комментариев: ${count}`} title={`Всего комментариев: ${count}`}>
    <ChatIcon />
    {count}
  </span>
}
