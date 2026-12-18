import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.resolve(__dirname, '../../scripts/check-record-gate-callers.cjs')
const CALL = 'const ok = useVoice(selectCanStartRecording)\n'
let tmp = ''

function tree(files: Record<string, string>): string {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'record-gate-'))
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(tmp, 'src/renderer', rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, body)
  }
  return tmp
}
const clean = () => ({
  'components/VoiceButton.tsx': CALL,
  'components/epics/EpicComposer.tsx': CALL,
  'state/voice.ts': 'export const selectCanRecord = () => 1\nexport const x = selectCanRecord()\n',
  'lib/voiceCopy.ts': '// mentions selectCanRecord in a comment\n',
})
const run = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, root, ...args], { encoding: 'utf8' })

afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  tmp = ''
})

describe('check-record-gate-callers', () => {
  it('passes a clean fixture', () => {
    const r = run(tree(clean()))
    expect(r.status, r.stderr).toBe(0)
  })
  it('fails on an unlisted caller', () => {
    const r = run(tree({ ...clean(), 'components/X.tsx': CALL }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('components/X.tsx')
  })
  it('fails on a stale row', () => {
    const r = run(tree({ ...clean(), 'components/epics/EpicComposer.tsx': 'export {}\n' }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('components/epics/EpicComposer.tsx')
  })
  it('fails on an idle comparison', () => {
    const r = run(tree({ ...clean(), 'components/X.tsx': "if (g.reason !== 'idle') {}\n" }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('components/X.tsx')
  })
  it('fails on a missing renderer dir', () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'record-gate-'))
    const r = run(tmp)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('src/renderer')
  })
  it('ignores a multi-line import continuation line', () => {
    const body = "import {\n  selectCanRecord,\n  other,\n} from '../state/voice'\nexport {}\n"
    const r = run(tree({ ...clean(), 'components/Imp.tsx': body }))
    expect(r.status, r.stderr).toBe(0)
  })
  it('treats export function selectCanRecord as a definition', () => {
    const body = 'export function selectCanRecord() { return 1 }\n'
    const r = run(tree({ ...clean(), 'state/def.ts': body }))
    expect(r.status, r.stderr).toBe(0)
  })
  it('fails when the tree has zero callers', () => {
    const r = run(tree({ 'a.ts': 'export {}\n' }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('vacuous')
  })
  it('fails when --max-files is exceeded', () => {
    const r = run(tree({ 'a.ts': 'export {}\n', 'b.ts': 'export {}\n' }), '--max-files=1')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('more than 1 files')
  })
  it('does not treat a dynamic import as an import statement', () => {
    const body = "import('./x').then((m) => m)\nconst a = selectCanRecord()\n"
    const r = run(tree({ ...clean(), 'components/Dyn.tsx': body }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('components/Dyn.tsx')
  })
  it('does not treat import.meta as an import statement', () => {
    const body = 'import.meta.env.DEV && foo()\nconst a = selectCanRecord()\n'
    const r = run(tree({ ...clean(), 'components/Meta.tsx': body }))
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('components/Meta.tsx')
  })
  it('ignores a default-plus-named multi-line import', () => {
    const body = "import Foo, {\n  selectCanRecord,\n} from './x'\nexport { Foo }\n"
    const r = run(tree({ ...clean(), 'components/Def.tsx': body }))
    expect(r.status, r.stderr).toBe(0)
  })
  it.each(['0', 'abc'])('fails on --max-files=%s', (v) => {
    const r = run(tree(clean()), `--max-files=${v}`)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('invalid')
  })
})
