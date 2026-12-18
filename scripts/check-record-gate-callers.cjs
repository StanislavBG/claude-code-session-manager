#!/usr/bin/env node
'use strict'

// Record-gate caller inventory (restored from voiceColdStartMatrix.test.ts as a lint).
// Every non-test renderer file that calls selectCanRecord / selectCanStartRecording
// must be listed in INVENTORY (each has a row in voiceColdStartMatrix.test.ts), and no
// renderer file may compare the gate reason to 'idle' itself.
// Usage: node scripts/check-record-gate-callers.cjs [repoRoot] [--max-files=<n>]. Exit 0 clean, 1 on any finding.

const fs = require('fs')
const path = require('path')

const argv = process.argv.slice(2)
const posArgs = argv.filter((a) => !a.startsWith('--'))
const maxArg = argv.find((a) => a.startsWith('--max-files='))
const ROOT = path.resolve(posArgs[0] || path.join(__dirname, '..'))
const RENDERER = path.join(ROOT, 'src', 'renderer')
const MAX_FILES = maxArg ? Number(maxArg.slice('--max-files='.length)) : 5000
if (!Number.isInteger(MAX_FILES) || MAX_FILES < 1) {
  console.error(`check-record-gate-callers: invalid ${maxArg}`)
  process.exit(1)
}

const INVENTORY = ['components/VoiceButton.tsx', 'components/epics/EpicComposer.tsx', 'state/voice.ts']

const GATE_RE = /selectCan(Start)?Record(ing)?\b/
const DEF_RE = /export (const|function) selectCan(Start)?Record(ing)?\b/
const COMMENT_RE = /^\s*(\*|\/\/)/
// Whitelist: only a static `import [type] [X,] {` opens a multi-line import; import.meta,
// import(...) and any other `import`-prefixed expression never can.
const IMPORT_OPEN_RE = /^\s*import\s+(type\s+)?([A-Za-z_$][\w$]*\s*,\s*)?\{/
// A complete single-line static import (`... from '...'` or a bare `import '...'`) is skipped.
const IMPORT_LINE_RE = /^\s*import\s[^(]*\bfrom\s*['"]|^\s*import\s*['"]/
const IMPORT_END_RE = /\bfrom\s*['"]/
const IDLE_RE = /reason\s*!==\s*'idle'/

function fail(msgs) {
  for (const m of msgs) console.error(`check-record-gate-callers: ${m}`)
  process.exit(1)
}

if (!fs.existsSync(RENDERER) || !fs.statSync(RENDERER).isDirectory()) fail([`missing renderer dir ${RENDERER}`])

const files = []
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue
      walk(full)
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) {
      files.push(full)
      if (files.length > MAX_FILES) fail([`more than ${MAX_FILES} files under ${RENDERER}; raise MAX_FILES deliberately`])
    }
  }
}
walk(RENDERER)

const rel = (p) => path.relative(RENDERER, p).split(path.sep).join('/')
const errors = []
const callers = []
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  let isCaller = false
  let inImport = false
  lines.forEach((l, i) => {
    if (COMMENT_RE.test(l)) return
    // An import statement (single- or multi-line) runs until its `from '...'` line.
    if (!inImport && IMPORT_LINE_RE.test(l)) return
    if (!inImport && IMPORT_OPEN_RE.test(l)) inImport = true
    if (inImport) {
      if (IMPORT_END_RE.test(l)) inImport = false
      return
    }
    if (GATE_RE.test(l) && !DEF_RE.test(l)) isCaller = true
    if (IDLE_RE.test(l)) errors.push(`${rel(f)}:${i + 1} compares the gate reason to 'idle' itself; use selectCanStartRecording`)
  })
  if (isCaller) callers.push(rel(f))
}

if (callers.length === 0) errors.push(`no record-gate callers found under ${RENDERER} (vacuous scan)`)
for (const c of callers) if (!INVENTORY.includes(c)) errors.push(`${c} calls the record gate but is not in INVENTORY; add a voiceColdStartMatrix row and list it`)
for (const c of INVENTORY) if (!callers.includes(c)) errors.push(`stale INVENTORY entry ${c}: file missing or no longer calls the record gate`)

if (errors.length) fail(errors)
console.log(`check-record-gate-callers: ok (${callers.length} callers, ${files.length} files)`)
