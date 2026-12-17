import './notifications.css'

/** Bell with the unread count; opens the feed. Sits in the phone bar and in the sidebar head. */
export function NotificationBell({ unread, onOpen, className = '' }: { unread: number; onOpen: () => void; className?: string }) {
  return (
    <button
      type="button"
      className={`bell ${className}`}
      // Two copies (the phone's top bar, the desktop menu): a «Помощь» tour takes the visible one.
      data-help="nav.bell"
      aria-label={unread > 0 ? `Уведомления, непрочитанных: ${unread}` : 'Уведомления'}
      onClick={onOpen}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </svg>
      {unread > 0 && (
        <span className="bell-count" aria-hidden="true">
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </button>
  )
}
