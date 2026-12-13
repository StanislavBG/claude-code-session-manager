/**
 * Guard: e2e specs must never touch the real HOME or the live scheduler queue.
 * All filesystem seeding goes through tests/e2e/_helpers/launchApp.ts sandboxes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')
const E2E_DIR = path.join(ROOT, 'tests', 'e2e')
const LAUNCH_HELPER = 'tests/e2e/_helpers/launchApp.ts'

type Rule = { name: string; re: RegExp; exempt?: string }

const RULES: Rule[] = [
  { name: 'os.homedir(', re: /\bos\.homedir\(/ },
  { name: 'homedir()', re: /(?<!\.)\bhomedir\(\)/ },
  { name: 'process.env.HOME', re: /process\.env\.HOME\b/ },
  {
    name: "'.claude', 'session-manager' outside a sandbox",
    // Flags the segment pair unless the preceding path.join arg is a sandbox variable.
    re: /(?<!sandbox\w*(?:\.\w+)*,\s*)['"]\.claude['"]\s*,\s*['"]session-manager['"]/,
  },
  { name: '_electron', re: /\b_electron\b/, exempt: LAUNCH_HELPER },
  { name: 'electron.launch(', re: /\belectron\.launch\(/, exempt: LAUNCH_HELPER },
]

/**
 * Strip comments so prose like "never os.homedir()" doesn't trip the guard.
 * Tracks block comments across lines and string literals ('', "", ``), so a
 * `/*` or `//` inside a string is code, and a code line starting with `*` is code.
 * Returns one code string per source line (comment text replaced by a space).
 */
function codeLines(src: string): string[] {
  const out: string[] = []
  let cur = ''
  let inBlock = false
  let quote: string | null = null
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '\n') {
      out.push(cur)
      cur = ''
      // Plain quotes cannot span lines; template literals can.
      if (quote === "'" || quote === '"') quote = null
      continue
    }
    if (inBlock) {
      if (c === '*' && n === '/') { inBlock = false; i++; cur += ' ' }
      continue
    }
    if (quote) {
      cur += c
      if (c === '\\') { if (n !== undefined && n !== '\n') { cur += n; i++ } }
      else if (c === quote) quote = null
      continue
    }
    if (c === '/' && n === '*') { inBlock = true; i++; continue }
    if (c === '/' && n === '/') {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    cur += c
  }
  out.push(cur)
  return out
}

export function scanSource(rel: string, src: string): string[] {
  const out: string[] = []
  const lines = src.split('\n')
  codeLines(src).forEach((code, i) => {
    if (!code.trim()) return
    for (const r of RULES) {
      if (r.exempt === rel) continue
      if (r.re.test(code)) out.push(`${rel}:${i + 1}: ${r.name} — ${lines[i].trim()}`)
    }
  })
  return out
}

function walk(dir: string): string[] {
  const files: string[] = []
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) files.push(...walk(p))
    else if (/\.(ts|mjs)$/.test(e.name)) files.push(p)
  }
  return files
}

describe('e2e isolation guard', () => {
  it('no e2e file touches the real HOME, live scheduler, or launches Electron outside launchApp', () => {
    const files = walk(E2E_DIR)
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.flatMap((f) =>
      scanSource(path.relative(ROOT, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')),
    )
    expect(offenders, `e2e isolation violations:\n${offenders.join('\n')}`).toEqual([])
  })

  it('launchApp.ts sets SM_SCHEDULER_HOME and HOME from its sandbox', () => {
    const src = fs.readFileSync(path.join(ROOT, LAUNCH_HELPER), 'utf8')
    expect(src).toMatch(/SM_SCHEDULER_HOME:\s*sandbox\.schedulerHome/)
    expect(src).toMatch(/\bHOME:\s*sandbox\.home/)
  })

  it('matcher flags synthetic offenders and allows sandbox/scheduled-plans paths', () => {
    const bad = [
      "const h = os.homedir()",
      "const h = homedir()",
      "const h = process.env.HOME",
      "path.join(realHome, '.claude', 'session-manager')",
      "await electron.launch({ args: ['.'] })",
      "import { _electron } from '@playwright/test'",
    ].join('\n')
    const hits = scanSource('tests/e2e/fake.spec.ts', bad)
    expect(hits.map((h) => h.split(':')[1])).toEqual(['1', '2', '3', '4', '5', '6'])
    const ok = [
      "path.join(sandbox.home, '.claude', 'session-manager')",
      "path.join(sandbox.schedulerHome, 'scheduled-plans')",
      '// never os.homedir()',
    ].join('\n')
    expect(scanSource('tests/e2e/fake.spec.ts', ok)).toEqual([])
    expect(scanSource(LAUNCH_HELPER, "await electron.launch({})")).toEqual([])
  })

  it('comment stripping tracks block comments and string literals', () => {
    const f = 'tests/e2e/fake.spec.ts'
    // (1) a code line starting with `*` outside a block comment is code.
    expect(scanSource(f, 'const a = 2\n  * os.homedir()')).toHaveLength(1)
    // (2) inside a multi-line block comment it is not.
    expect(scanSource(f, '/*\n  prose\n  os.homedir()\n*/\nconst x = 1')).toEqual([])
    // (3) code after a closed one-line block comment is code.
    expect(scanSource(f, '/* c */ os.homedir()')).toHaveLength(1)
    // (4) `/*` inside a string does not open a block.
    expect(scanSource(f, "const g = '**/*.ts'\nconst h = os.homedir()")).toHaveLength(1)
    // (5) `//` inside a string does not truncate the line.
    expect(scanSource(f, "const u = 'http://x'; os.homedir()")).toHaveLength(1)
  })
})
