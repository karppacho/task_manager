import { comparePeople, normalizeSearch, type ChatDto, type UserDto } from '@task-manager/shared/model'
import { errorCode } from '../api/errors'
import { fullName } from '../workspace'

/** The other person of a direct chat; undefined for a group or when they are not in the directory. */
export function otherPerson(chat: ChatDto, meId: string, people: Map<string, UserDto>): UserDto | undefined {
  if (chat.kind !== 'direct') return undefined
  const id = chat.memberIds.find((memberId) => memberId !== meId)
  return id ? people.get(id) : undefined
}

export function directChatCandidates(users: readonly UserDto[], units: ReadonlyMap<string, { name: string }>, meId: string, query: string): UserDto[] {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean)
  return users.filter(user => {
    if (user.disabled || user.id === meId) return false
    const department = user.unitId ? units.get(user.unitId)?.name : ''
    const text = normalizeSearch([fullName(user), user.jobTitle, department].join(' '))
    return words.every(word => text.includes(word))
  }).sort(comparePeople)
}

/** A group's name, or the other person's name in a direct chat. */
export function chatTitle(chat: ChatDto, meId: string, people: Map<string, UserDto>): string {
  if (chat.kind === 'summaries') return 'Сводки Task manager'
  if (chat.kind === 'group') return chat.title ?? 'Без названия'
  const other = otherPerson(chat, meId, people)
  return other ? fullName(other) : 'Личный чат'
}

/** «Вы: …», «Анна: …» or just the text; files-only messages show «Файл». */
export function lastMessagePreview(chat: ChatDto, meId: string, people: Map<string, UserDto>): string {
  const last = chat.lastMessage
  if (!last) return 'Сообщений пока нет'
  const text = last.body.trim() || (chat.kind === 'summaries' ? 'Сводка о завершённых задачах' : 'Файл')
  if (last.authorId === null) return text
  if (last.authorId === meId) return `Вы: ${text}`
  // In a direct chat the author is clear from the title.
  if (chat.kind === 'direct') return text
  const author = people.get(last.authorId)
  return author ? `${author.firstName}: ${text}` : text
}

/** The chat is gone for this viewer: deleted, or they were removed from it. */
export function isChatGone(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'not_found' || code === 'forbidden'
}
