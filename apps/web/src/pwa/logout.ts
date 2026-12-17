export const LOGOUT_TIMEOUT_MS = 3000

/** Begin the best-effort server exchange, then close locally without waiting for any network response. No request is queued offline. */
export function beginLocalLogout(send: (signal: AbortSignal) => Promise<unknown>, finish: () => void): Promise<boolean> {
  const controller = new AbortController()
  let remote: Promise<unknown>
  try { remote = send(controller.signal) } catch (error) { remote = Promise.reject(error) }
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new DOMException('Logout was not confirmed', 'TimeoutError'))
    }, LOGOUT_TIMEOUT_MS)
  })
  finish()
  return Promise.race([remote, timeout]).then(() => true, () => false).finally(() => clearTimeout(timer))
}
