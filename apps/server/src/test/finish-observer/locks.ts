import { readFile, unlink, writeFile } from 'node:fs/promises'

/** Four prior out locks plus this observer out lock. Never steal a stale lock or stop its process. */
export async function claimLocks(files: string[], owner: string): Promise<() => Promise<void>> {
  if (files.length !== 5 || new Set(files).size !== 5) throw new Error('Exactly five distinct execution locks required')
  const claimed: string[] = []
  const release = async () => {
    const errors: unknown[] = []
    for (const file of [...claimed].reverse()) {
      try {
        if (await readFile(file, 'utf8') !== owner) throw new Error('Execution lock ownership changed; refusing removal')
        await unlink(file)
      } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Observer execution lock cleanup failed')
  }
  try {
    for (const file of files) { await writeFile(file, owner, { flag: 'wx', mode: 0o600 }); claimed.push(file) }
    return release
  } catch (original) {
    try { await release() } catch (cleanup) { throw new AggregateError([original, cleanup], 'Observer lock acquisition and cleanup failed') }
    throw original
  }
}
