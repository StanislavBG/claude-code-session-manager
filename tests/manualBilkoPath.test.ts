import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error — plain .mjs module with no type declarations
import { defaultBilkoDir } from '../web/manual/bilkoPath.mjs'

const GIT_OPTS = { timeout: 15000, stdio: 'ignore' as const }

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], GIT_OPTS)
}

describe('defaultBilkoDir', () => {
  let tmp: string
  let main: string
  let worktree: string

  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'manual-bilko-path-')))
    main = join(tmp, 'main')
    worktree = join(tmp, 'worktrees', 'sm-job-x')
    mkdirSync(main)
    git(main, 'init', '-q')
    writeFileSync(join(main, 'README.md'), 'x\n')
    git(main, 'add', 'README.md')
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init')
    git(main, 'worktree', 'add', '-q', '-b', 'sm-job/x', worktree)
  })

  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  })

  it('resolves Bilko beside the main checkout from the main checkout', () => {
    expect(defaultBilkoDir(main)).toBe(join(tmp, 'Bilko'))
  })

  it('resolves Bilko beside the main checkout from a linked worktree', () => {
    expect(defaultBilkoDir(worktree)).toBe(join(tmp, 'Bilko'))
  })

  it('falls back to <dir>/../Bilko outside a git repo', () => {
    const plain = join(tmp, 'plain', 'dir')
    mkdirSync(plain, { recursive: true })
    // Stop git's upward search at tmp, so a TMPDIR inside some git repo cannot
    // make this "outside a repo" case resolve against that repo.
    const prev = process.env.GIT_CEILING_DIRECTORIES
    process.env.GIT_CEILING_DIRECTORIES = tmp
    try {
      expect(defaultBilkoDir(plain)).toBe(join(tmp, 'plain', 'Bilko'))
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES
      else process.env.GIT_CEILING_DIRECTORIES = prev
    }
  })

  it('falls back to <dir>/../Bilko when the common dir is not <main>/.git (bare repo)', () => {
    const bare = join(tmp, 'bare.git')
    const bareWt = join(tmp, 'bare-wt', 'sm-job-y')
    execFileSync('git', ['clone', '-q', '--bare', main, bare], GIT_OPTS)
    git(bare, 'worktree', 'add', '-q', '-b', 'sm-job/y', bareWt)
    expect(defaultBilkoDir(bareWt)).toBe(join(tmp, 'bare-wt', 'Bilko'))
  })
})
