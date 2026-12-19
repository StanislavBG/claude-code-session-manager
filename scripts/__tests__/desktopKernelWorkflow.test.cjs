/**
 * desktopKernelWorkflow.test.cjs — .github/workflows/desktop-kernel.yml shape
 * (PRD 5936 ac-1..ac-5). Parses the YAML with js-yaml; no network.
 *
 * Run: timeout 300 npx vitest run scripts/__tests__/desktopKernelWorkflow
 */

'use strict';

import { test, expect, describe } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { layoutFor, LAYOUT_KEYS } = require('../../src/main/lib/desktop/smArchiveLayout.cjs');

const FILE = path.join(__dirname, '..', '..', '.github', 'workflows', 'desktop-kernel.yml');
const raw = fs.readFileSync(FILE, 'utf8');
const wf = yaml.load(raw);
const jobs = wf.jobs;
const build = jobs.build;
const publish = jobs.publish;
const allSteps = Object.values(jobs).flatMap((j) => j.steps || []);
const runOf = (job) => (job.steps || []).filter((s) => s.run).map((s) => s.run).join('\n');

describe('desktop-kernel workflow', () => {
  test('ac-1: dispatch inputs validated by regex first, reach run: only via env', () => {
    const on = wf.on || wf[true];
    expect(Object.keys(on)).toEqual(['workflow_dispatch']);
    expect(Object.keys(on.workflow_dispatch.inputs).sort()).toEqual(['release_tag', 'tag']);
    const first = jobs.validate.steps[0];
    expect(first.run).toMatch(/\[\[ "\$TAG" =~ \^/);
    expect(first.run).toMatch(/\[\[ "\$RELEASE_TAG" =~ \^/);
    expect(jobs.validate.env.TAG).toContain('inputs.tag');
    expect(build.needs).toBe('validate');
    for (const s of allSteps) if (s.run) expect(s.run).not.toMatch(/\$\{\{/);
  });

  test('ac-1: matrix covers the four targets and apply-patches runs first', () => {
    const t = build.strategy.matrix.include.map((m) => `${m.os}-${m.arch}`).sort();
    expect(t).toEqual(['darwin-arm64', 'linux-arm64', 'linux-x64', 'win32-x64']);
    const firstRun = build.steps.find((s) => s.run);
    expect(firstRun.run).toContain('scripts/desktop-kernel/apply-patches.cjs');
    expect(firstRun.run).toContain('set -euo pipefail');
    expect(build.defaults.run.shell).toBe('bash');
  });

  test('ac-2: archive contents, hash-locked brain, verify step', () => {
    const r = runOf(build);
    expect(r).toMatch(/pip install[^\n]*--require-hashes[\s\S]*-r "\$LOCK_FILTERED"/);
    const locks = build.strategy.matrix.include.map((m) => m.lock);
    expect(new Set(locks)).toEqual(new Set(['brain-lock.txt', 'brain-lock-windows.txt']));
    const verify = build.steps.find((s) => /verify/i.test(s.name));
    for (const f of ['$CLIENT', 'brain/', 'protocol/freefall-protocol.v1.json', 'THIRD_PARTY_NOTICES/freefall-LICENSE']) {
      expect(verify.run).toContain(f);
    }
    expect(verify.run).toMatch(/exit 1/);
    const pack = build.steps.findIndex((s) => /pack/i.test(s.name));
    expect(build.steps.indexOf(verify)).toBeLessThan(pack);
    const clients = build.strategy.matrix.include.map((m) => m.client);
    for (const c of clients) expect(c).toMatch(/^sm-desktop-/);
  });

  test('ac-3: RUST_TOOLCHAIN read from upstream ci.yml, never hard-coded', () => {
    const step = build.steps.find((s) => s.run && s.run.includes('RUST_TOOLCHAIN not found'));
    expect(step.run).toContain('.github/workflows/ci.yml');
    expect(step.run).toMatch(/exit 1/);
    expect(raw).not.toMatch(/\b1\.\d{2,}\.\d+\b/);
    expect(raw).not.toMatch(/toolchain install "?(stable|nightly|\d)/);
  });

  test('ac-4: only the three pinned actions; permissions contents:write only', () => {
    const allowed = new Set([
      'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
      'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
      'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093',
    ]);
    const uses = allSteps.filter((s) => s.uses).map((s) => s.uses);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(allowed.has(u)).toBe(true);
    for (const j of Object.values(jobs)) expect(j.uses).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: 'write' });
    for (const j of Object.values(jobs)) if (j.permissions) expect(j.permissions).toEqual({ contents: 'write' });
  });

  test('ac-5: fail-fast off, build-<os>-<arch> names, publish gated on all', () => {
    expect(build.strategy['fail-fast']).toBe(false);
    expect(build.name).toBe('build-${{ matrix.os }}-${{ matrix.arch }}');
    expect([].concat(publish.needs)).toContain('build');
    expect(publish.if).toBeUndefined();
    const r = runOf(publish);
    expect(r).toMatch(/gh release view "\$RELEASE_TAG"[\s\S]*gh release create "\$RELEASE_TAG"[^\n]*--prerelease/);
    expect(r).toMatch(/gh release upload[^\n]*--clobber/);
    expect(r).toMatch(/sha256sum[^\n]*> SHA256SUMS/);
    expect(r).toContain('SHA256SUMS');
  });

  test('5947 ac-3: every leg packs the contract asset with the contract entries', () => {
    const legs = build.strategy.matrix.include;
    expect(legs.map((m) => `${m.os}-${m.arch}`).sort()).toEqual([...LAYOUT_KEYS].sort());
    const verify = build.steps.find((s) => /verify/i.test(s.name));
    const m = verify.run.match(/entries=\(([^)]*)\)/);
    expect(m).not.toBeNull();
    const tokens = m[1].trim().split(/\s+/).map((t) => t.replace(/^"|"$/g, ''));
    const pack = build.steps.find((s) => /pack/i.test(s.name));
    expect(pack.run).toContain('out/$ASSET');
    expect(pack.run).toMatch(/7z a -tzip[^\n]*\$ASSET/);
    expect(build.env.ASSET).toBe('${{ matrix.asset }}');
    for (const leg of legs) {
      const l = layoutFor(`${leg.os}-${leg.arch}`);
      const vars = { $CLIENT: leg.client, $BRAIN: leg.brain, $PYBIN: leg.python };
      expect(leg.asset).toBe(l.asset);
      expect(tokens.map((t) => vars[t] ?? t)).toEqual(l.entries);
      expect(leg.pyUrl).toMatch(/^https:\/\//);
      expect(String(leg.pySha256)).toMatch(/^[0-9a-f]{64}$/);
    }
    const upload = build.steps.find((s) => s.uses && s.uses.startsWith('actions/upload-artifact'));
    expect(upload.with.path).toBe('out/${{ matrix.asset }}');
  });

  test('5947 ac-2/ac-3: interpreter download is SHA-256-checked; unpinned refuses; launcher + SUMS', () => {
    const fetch = build.steps.find((s) => /interpreter/i.test(s.name));
    expect(fetch.run).toContain('"$PY_URL"');
    expect(fetch.run).toContain('[[ "$PY_SHA256" =~ ^[0-9a-f]{64}$ ]] || {');
    expect(fetch.run).toMatch(/bad pySha256[^\n]*exit 1/);
    expect(fetch.run).toMatch(/if \[ "\$got" != "\$PY_SHA256" \]; then[^\n]*exit 1/);
    const idx = (re) => build.steps.findIndex((s) => re.test(s.name));
    expect(idx(/interpreter/i)).toBeLessThan(idx(/brain runtime/i));
    const brain = build.steps.find((s) => /brain runtime/i.test(s.name)).run;
    expect(brain).toContain('PIP_PY="stage/$PYBIN"');
    const launcher = build.steps.find((s) => /launcher/i.test(s.name)).run;
    expect(launcher).toContain('PYTHONPATH="$here/brain/site-packages"');
    expect(launcher).toContain('PYTHONPATH=%~dp0brain\\site-packages');
    expect(runOf(publish)).toContain('sha256sum sm-desktop-* > SHA256SUMS');
  });

  test('PRD 5964: brain install filters the lock and expands TARGET_ARGS safely', () => {
    const step = build.steps.find((s) => /Install brain runtime/.test(s.name || ''));
    expect(step.run).toContain('node sm/scripts/desktop-kernel/filter-lock.cjs "src/scripts/$LOCK" "$LOCK_FILTERED" "$KOS"');
    expect(step.run).toContain('LOCK_FILTERED="$RUNNER_TEMP/');
    expect(step.run).toContain('-r "$LOCK_FILTERED"');
    expect(step.run).toContain('${TARGET_ARGS[@]+"${TARGET_ARGS[@]}"}');
    expect(step.run.replace(/\$\{TARGET_ARGS\[@\]\+"\$\{TARGET_ARGS\[@\]\}"\}/g, '')).not.toContain('"${TARGET_ARGS[@]}"');
  });

  test('PRD 6006: setuptools build backend importable for the ./src install on every leg', () => {
    const run = build.steps.find((s) => /Install brain runtime/.test(s.name || '')).run;
    const lines = run.split('\n');
    // Join backslash-continued lines into logical commands.
    const cmds = [];
    for (let i = 0, cur = ''; i < lines.length; i++) {
      cur += (cur ? ' ' : '') + lines[i].trim();
      if (!/\\$/.test(lines[i].trimEnd())) { cmds.push(cur); cur = ''; }
    }
    const srcCmds = cmds.filter((c) => /pip install/.test(c) && /\.\/src\s*$/.test(c));
    expect(srcCmds).toHaveLength(2);
    const posix = srcCmds.find((c) => c.includes('PYTHONPATH='));
    expect(posix).toContain('PYTHONPATH="$PWD/stage/brain/site-packages" "$PIP_PY" -m pip install');
    for (const c of srcCmds) {
      expect(c).toContain('--no-build-isolation');
      expect(c).toContain('--no-deps');
    }
    // PYTHONPATH appears only on the ./src call.
    expect(cmds.filter((c) => c.includes('PYTHONPATH='))).toEqual([posix]);
    // win32: host-side setuptools from the hash-locked filtered lock.
    const host = cmds.find((c) => /pip install/.test(c) && c.includes('"$SETUPTOOLS_REQ"'));
    expect(host).toContain('--require-hashes');
    expect(host).toContain('--only-binary=:all:');
    expect(host).toContain('--no-deps');
    expect(host).not.toContain('--target');
    expect(run).toMatch(/SETUPTOOLS_REQ=[^\n]*\n[^\n]*awk[^\n]*setuptools==[^\n]*"\$LOCK_FILTERED" > "\$SETUPTOOLS_REQ"/);
    expect(run).toContain("grep -q -- '--hash=sha256:' \"$SETUPTOOLS_REQ\"");
    // Guard precedes the ./src install.
    const guard = "[ -d stage/brain/site-packages/setuptools ] || { echo 'setuptools missing from lock'; exit 1; }";
    expect(run).toContain(guard);
    const srcAt = run.indexOf('site-packages ./src');
    expect(run.indexOf(guard)).toBeLessThan(srcAt);
    expect(run.indexOf('-r "$SETUPTOOLS_REQ"')).toBeLessThan(srcAt);
  });

  test('PRD 6021: win32 setuptools awk extraction is CRLF-safe', () => {
    const run = build.steps.find((s) => /Install brain runtime/.test(s.name || '')).run;
    const awkLine = run.split('\n').find((l) => /awk '/.test(l) && l.includes('> "$SETUPTOOLS_REQ"'));
    expect(awkLine).toBeTruthy();
    expect(run).toMatch(/SETUPTOOLS_REQ=[^\n]*\n[^\n]*awk[^\n]*setuptools==[^\n]*"\$LOCK_FILTERED" > "\$SETUPTOOLS_REQ"/);
    const prog = awkLine.match(/awk '([^']*)'/)[1];
    const at = (s) => prog.indexOf(s);
    const sub = at('sub(/\\r$/,"")');
    expect(sub).toBeGreaterThan(at('/^setuptools==/'));
    expect(sub).toBeLessThan(at('print'));
    expect(sub).toBeLessThan(at('$0 !~ /\\\\$/'));

    const { spawnSync } = require('node:child_process');
    if (spawnSync('awk', ['BEGIN{}']).status !== 0) return; // awk not on PATH
    const input = 'setuptools==70.0.0 \\\r\n    --hash=sha256:aa \\\r\n    --hash=sha256:bb\r\nnext==1\r\n';
    const r = spawnSync('awk', [prog], { input, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('setuptools==70.0.0');
    expect(r.stdout).toContain('--hash=sha256:aa');
    expect(r.stdout).toContain('--hash=sha256:bb');
    expect(r.stdout).not.toContain('next==1');
  });
  test('PRD 6029: win32 interpreter zip unpacks with host python zipfile, no unzip', () => {
    expect(raw).not.toMatch(/\bunzip\b/);
    const run = build.steps.find((s) => /interpreter/i.test(s.name || '')).run;
    const start = run.indexOf('if [ "$KOS" = win32 ]; then');
    const win = run.slice(start, run.indexOf('\nelse', start));
    expect(win).toContain('if command -v python3 >/dev/null 2>&1; then HOST_PY=python3; else HOST_PY=python; fi');
    expect(win).toContain('"$HOST_PY" -m zipfile -e dl/python-archive stage/python');
  });
});
