// This entry imports no application module until the ES5 browser check has admitted the browser.
declare global {
  interface Window {
    TaskManagerStartup?: { allowed: boolean; ready: () => void; failed: () => void }
  }
}

const startup = window.TaskManagerStartup
if (startup?.allowed) void import('./main').then(() => startup.ready(), () => startup.failed())

export {}
