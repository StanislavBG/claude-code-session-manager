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
const run = (root: string) => spawnSync(process.execPath, [SCRIPT, root], { encoding: 'utf8' })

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
})
