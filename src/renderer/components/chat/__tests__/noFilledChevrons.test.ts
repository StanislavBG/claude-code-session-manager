import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const dir = join(__dirname, '..')
function walk(d: string): string[] {
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n)
    if (statSync(p).isDirectory()) return walk(p)
    return /\.tsx?$/.test(n) && !n.startsWith('noFilledChevrons') ? [p] : []
  })
}

describe('chat chevrons', () => {
  it('no filled triangle chevrons remain in components/chat', () => {
    const hits = walk(dir).filter((f) => /[\u25B8\u25BE]/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
})
