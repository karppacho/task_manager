// Absolute links into the app, for text read outside it: AI assistants (MCP) and Telegram messages.
// `publicUrl` is PUBLIC_URL without the trailing slash.

/** Opens the task card. */
export function taskLink(publicUrl: string, taskId: string): string {
  return `${publicUrl}/?task=${taskId}`
}

/** Opens the task on its files, where the person presses «Прикрепить». */
export function attachLink(publicUrl: string, taskId: string): string {
  return `${publicUrl}/?task=${taskId}&attach=1`
}
