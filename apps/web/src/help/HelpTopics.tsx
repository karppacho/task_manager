import { HELP_TOPICS, type HelpTopic } from '@task-manager/shared/model'

const paths = {
  tasks: 'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
  task: 'M9 4H5v17h14V4h-4M9 2h6v4H9zM8 13l3 3 5-6',
  roadmap: 'M3 5h11m3 0h4M3 12h3m4 0h11M3 19h8m4 0h6M14 3v4M6 10v4m5 3v4',
  people: 'M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M2 21v-1a6 5 0 0 1 6-5h4a6 5 0 0 1 6 5v1M17 4q6 4 0 8M18 15q4 1 4 6',
  chat: 'M7 18l-4 3v-8a9 9 0 1 1 4 5ZM8 10h8M8 14h6',
  chats: 'M6 17 2 20V8a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4v5a4 4 0 0 1-4 4H6Zm3 1a4 4 0 0 0 3 2h6l4 2V12a4 4 0 0 0-3-4',
  rating: 'M12 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1Z',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  admin: 'M12 2l8 4v6q0 6-8 10-8-4-8-10V6ZM8 12l3 3 5-6',
  settings: 'M4 5h5m4 0h7M4 12h9m4 0h3M4 19h2m4 0h10M9 3v4m8 3v4m-7 3v4',
  book: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1v14',
  quick: 'M13 2 4 14h7l-1 8 10-12h-7z',
  search: 'M20 20l-5-5M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  clear: 'M5 5l14 14M19 5L5 19',
  down: 'M6 9l6 6 6-6',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
}

export function HelpIcon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}

interface Props {
  topics: { id: HelpTopic; count: number }[]
  topic: HelpTopic
  onTopic: (next: HelpTopic) => void
  compact: boolean
}

export function HelpTopics({ topics, topic, onTopic, compact }: Props) {
  const selected = topics.find(({ id }) => id === topic)
  return (
    <>
      {!compact && (
        <nav className="card help-menu" aria-label="Разделы помощи">
          <h2 className="help-title"><HelpIcon name="book" size={20} />Разделы</h2>
          <div className="help-topics" role="group" aria-label="Раздел помощи">
            {topics.map(({ id, count }) => (
              <button key={id} type="button" aria-pressed={id === topic} aria-label={HELP_TOPICS[id]}
                aria-describedby={`help-count-${id}`} onClick={() => onTopic(id)}>
                <HelpIcon name={id} />
                <span>{HELP_TOPICS[id]}</span>
                <span id={`help-count-${id}`} className="help-topic-count">{count}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
      <label className="help-topic-select">
        <select aria-label="Категория справки" value={selected?.id ?? ''}
          onChange={event => {
            const next = topics.find(({ id }) => id === event.target.value)
            if (next) onTopic(next.id)
          }}>
          {!selected && <option value="" disabled>Выберите категорию</option>}
          {topics.map(({ id }) => <option key={id} value={id}>{HELP_TOPICS[id]}</option>)}
        </select>
        <span className="help-selected" aria-hidden="true">
          <HelpIcon name={topic} />
          <span>{selected ? HELP_TOPICS[topic] : 'Выберите категорию'}</span>
          {selected && <span className="help-count">{selected.count}</span>}
          <HelpIcon name="down" />
        </span>
      </label>
    </>
  )
}
