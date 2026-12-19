#!/usr/bin/env node
'use strict';
/**
 * apply-patches.cjs — apply SM's rename patches (patches/<tag>/*.patch) to a
 * clean export of upstream Freefall at <tag>. The given checkout is never
 * written: the tag is exported into a throwaway copy first.
 *
 * Usage: node scripts/desktop-kernel/apply-patches.cjs [--check] [--skip-if-missing]
 *          [--out DIR] [--patches-root DIR] [<src>] <tag>
 *   <src> defaults to $FREEFALL_SRC, else ~/Projects/freefall.
 *   --check            apply into the copy, report, then delete the copy.
 *   --skip-if-missing  print `SKIP <reason>` and exit 0 when <src> is unreadable.
 *   --out DIR          move the patched tree to DIR (must not exist).
 *
 * Exit codes (read by the kernel-build CI workflow and freefall:bump):
 *   0 every patch applied  ·  1 stale hunk (`STALE <patch> <file> hunk #N`)
 *   2 `no-patches <tag>`   ·  3 not a git checkout, or HEAD is not <tag>
 *   64 usage error
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const K = require('./kernel-src.cjs');

function parseArgs(argv) {
  const o = { check: false, skipIfMissing: false, out: null, patchesRoot: K.PATCHES_ROOT, pos: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--skip-if-missing') o.skipIfMissing = true;
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--patches-root') o.patchesRoot = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`);
    else o.pos.push(a);
  }
  if (o.pos.length === 1) o.pos.unshift(K.defaultSrc());
  if (o.pos.length !== 2) throw new Error('need [<src>] <tag>');
  [o.src, o.tag] = o.pos;
  return o;
}

/** Map git apply's "patch failed: FILE:LINE" back to the hunk number. */
function staleHunk(patchFile, stderr) {
  const m = /patch failed: (.+):(\d+)/.exec(stderr);
  if (!m) return { file: '?', hunk: '?', detail: stderr.trim().split('\n')[0] || 'git apply failed' };
  const [, file, line] = m;
  let cur = null;
  let n = 0;
  for (const l of fs.readFileSync(patchFile, 'utf8').split('\n')) {
    const d = /^diff --git a\/(\S+) /.exec(l);
    if (d) {
      cur = d[1];
      n = 0;
      continue;
    }
    const h = /^@@ -(\d+)/.exec(l);
    if (h && cur === file) {
      n++;
      if (h[1] === line) return { file, hunk: n, detail: l };
    }
  }
  return { file, hunk: '?', detail: `line ${line}` };
}

function run(argv, out = console) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    out.error(`apply-patches: ${e.message}`);
    return 64;
  }
  if (!K.readable(o.src)) {
    if (o.skipIfMissing) {
      out.log(`SKIP source unreadable: ${o.src}`);
      return 0;
    }
    out.error(`apply-patches: not-a-git-checkout ${o.src} (unreadable)`);
    return 3;
  }
  const patches = K.listPatches(o.tag, o.patchesRoot);
  if (patches.length === 0) {
    out.error(`no-patches ${o.tag}`);
    return 2;
  }
  const problem = K.atTagProblem(o.src, o.tag);
  if (problem) {
    out.error(`apply-patches: ${problem}`);
    return 3;
  }
  const copy = K.exportTag(o.src, o.tag);
  let keep = false;
  try {
    for (const p of patches) {
      try {
        execFileSync('git', ['-C', copy, 'apply', '--whitespace=nowarn', p], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        const s = staleHunk(p, String(e.stderr || ''));
        out.error(`STALE ${path.basename(p)} ${s.file} hunk #${s.hunk}: ${s.detail}`);
        return 1;
      }
      out.log(`ok ${path.basename(p)}`);
    }
    if (o.check) {
      out.log(`CHECK ${o.tag}: ${patches.length} patches apply`);
    } else if (o.out) {
      fs.rmSync(path.join(copy, '.git'), { recursive: true, force: true });
      moveTree(copy, o.out);
      keep = true;
      out.log(`APPLIED ${o.tag} -> ${o.out}`);
    } else {
      keep = true;
      out.log(`APPLIED ${o.tag} -> ${copy}`);
    }
    return 0;
  } finally {
    if (!keep) fs.rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * Move a directory tree. rename() cannot cross drives/devices (EXDEV, e.g.
 * Windows %TEMP% on C: -> checkout on D:), so on EXDEV only: replace any
 * existing dest with a recursive copy, then remove src. A failed copy removes
 * the partial dest and rethrows the original error.
 */
function moveTree(src, dest, fsImpl = fs) {
  try {
    fsImpl.renameSync(src, dest);
    return;
  } catch (e) {
    if (!e || e.code !== 'EXDEV') throw e;
  }
  fsImpl.rmSync(dest, { recursive: true, force: true });
  try {
    fsImpl.cpSync(src, dest, { recursive: true });
  } catch (e) {
    try { fsImpl.rmSync(dest, { recursive: true, force: true }); } catch { /* keep original error */ }
    throw e;
  }
  fsImpl.rmSync(src, { recursive: true, force: true });
}

module.exports = { run, staleHunk, parseArgs, moveTree };

if (require.main === module) process.exit(run(process.argv.slice(2)));
