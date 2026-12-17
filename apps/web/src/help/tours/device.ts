// What this browser says about itself, for the texts of the tours about notifications on the phone and about installing the app. They
// are the facts the cards of «Настройки» read (pwa/usePush.ts, pwa/install.ts), taken here on their own: those modules reach for the
// API, and a tour never does (help/engine/tour.test.ts). Nothing is asked of the device — no permission, no subscription, no prompt —
// and nothing is stored: the state is read when a tour starts.

/** Where push stands on this device, as far as the browser alone can tell (the first four are the card's own statuses). */
export type PushDevice =
  /** The test site: it has no server, so no notifications come. */
  | 'demo'
  /** iPhone or iPad in a browser tab: push works only in the app installed on the «Домой» screen. */
  | 'ios-install'
  /** The browser cannot receive push at all. */
  | 'unsupported'
  /** The person forbade notifications for the site. */
  | 'denied'
  /** Allowed (the subscription itself is the card's to say). */
  | 'granted'
  /** Not asked yet. */
  | 'default'

const userAgent = (): string => (typeof navigator === 'undefined' ? '' : (navigator.userAgent ?? ''))

/** iPhone and iPad (an iPad says «Macintosh»; touch support gives it away). */
export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return /iPad|iPhone|iPod/.test(userAgent()) || (/Macintosh/.test(userAgent()) && navigator.maxTouchPoints > 1)
}

export function isAndroidDevice(): boolean {
  return /Android/i.test(userAgent())
}

/** A touch screen (a phone, a tablet), whatever its width: there is no edge of a bar to drag with a pointer (roadmap/RoadmapPage.tsx). */
export function isTouchScreen(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true
}

/** Running as an installed app, not in a browser tab. */
export function isInstalledApp(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

function canReceivePush(): boolean {
  return typeof window !== 'undefined' && typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

/** The same order the card of «Уведомления на этом устройстве» goes by. */
export function pushDevice(): PushDevice {
  if (import.meta.env.VITE_DEMO === '1') return 'demo'
  if (isIosDevice() && !isInstalledApp()) return 'ios-install'
  if (!canReceivePush()) return 'unsupported'
  return Notification.permission
}
