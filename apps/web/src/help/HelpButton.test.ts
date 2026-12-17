import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The round «?» of «Помощь» has one look everywhere (the user's wish of 03.11): the screens that had an «i» or a «?» of their own use
// HelpButton. Components have no render tests here (vitest without a DOM), so the code is read.

const SRC = fileURLToPath(new URL('..', import.meta.url))

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return tsxFiles(path)
    return entry.name.endsWith('.tsx') ? [path] : []
  })
}

describe('the «?» of «Помощь»', () => {
  it('is one component in the task card, «Рейтинг», «Пульс» (page and card) and «Администрирование»', () => {
    for (const file of ['components/TaskPanel.tsx', 'components/RatingPage.tsx', 'pulse/PulsePage.tsx', 'pulse/PulseBlock.tsx', 'admin/AdminPage.tsx']) {
      const code = readFileSync(join(SRC, file), 'utf8')
      expect(code, file).toContain('<HelpButton')
      expect(code, file).not.toContain('<HelpSheet')
    }
  })

  it('has no «i» left anywhere', () => {
    for (const file of tsxFiles(SRC)) {
      const code = readFileSync(file, 'utf8')
      expect(code, file).not.toMatch(/info-button|>\s*i\s*</)
    }
  })
})
