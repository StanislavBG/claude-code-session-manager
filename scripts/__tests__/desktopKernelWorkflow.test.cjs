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

  describe('PRD 6370: the darwin leg proves the Mac client before anything is published', () => {
    const named = (name) => build.steps.find((s) => s.name === name) || {};
    const at = (name) => build.steps.findIndex((s) => s.name === name);
    const TESTS = 'Test client (macOS)';
    const SMOKE = 'Smoke-test packed archive (macOS)';
    // Backslash-continued lines joined, so a command's flags are matched as one line.
    const joined = (name) => String(named(name).run).replace(/\\\n\s*/g, '');

    test('swift tests run on darwin before the release build and fail on zero tests', () => {
      const step = named(TESTS);
      expect(step.if).toBe("matrix.os == 'darwin'");
      expect(step['continue-on-error']).toBeUndefined();
      expect(step.run).toContain('set -euo pipefail');
      expect(step.run).toMatch(/^swift test --package-path src\/app --filter SM 2>&1 \| tee "\$log"$/m);
      expect(at(TESTS)).toBeGreaterThan(-1);
      expect(at(TESTS)).toBeLessThan(at('Build client (macOS)'));
      const guard = step.run.match(/grep -Eq '([^']+)' "\$log" \|\| \{[^\n]*exit 1; \}/);
      expect(guard).not.toBeNull();
      const re = new RegExp(guard[1]);
      expect(re.test('Test run with 17 tests in 2 suites passed after 0.1 seconds.')).toBe(true);
      expect(re.test('Test run with 1 test passed after 0.1 seconds.')).toBe(true);
      expect(re.test('Test run with 0 tests in 0 suites passed after 0.0 seconds.')).toBe(false);
      expect(re.test('Test run with 17 tests in 2 suites failed after 0.1 seconds.')).toBe(false);
    });

    test('smoke step runs the extracted archive on darwin, after pack and before upload', () => {
      const step = named(SMOKE);
      expect(step.if).toBe("matrix.os == 'darwin'");
      expect(step['continue-on-error']).toBeUndefined();
      expect(step['timeout-minutes']).toBeGreaterThan(0);
      expect(at(SMOKE)).toBeGreaterThan(at('Pack archive'));
      expect(at(SMOKE)).toBeLessThan(at('Upload build artifact'));
      const r = joined(SMOKE);
      expect(r).toContain('set -euo pipefail');
      expect(r).toContain('archive="$GITHUB_WORKSPACE/out/$ASSET"');
      expect(r).toMatch(/dir="\$\(mktemp -d [^\n]*\n[\s\S]*tar -xzf "\$archive" -C "\$dir"\ncd "\$dir"/);
      expect(r).toContain('"./$BRAIN" --help');
      expect(r).toContain('codesign --verify "./$CLIENT"');
      expect(r).toContain('"./$CLIENT" doctor --json');
      expect(r).toContain('("screen_recording", "accessibility", "post_events", "listen_input")');
      expect(r).toContain('is not bool');
    });

    test('drive without --supervised must be refused', () => {
      const r = joined(SMOKE);
      expect(r).toMatch(/^"\.\/\$CLIENT" connect --mode drive <\/dev\/null [^\n]*\|\| code=\$\?$/m);
      expect(r).toMatch(/if \[ "\$code" = 0 \][^\n]*drive mode needs[^\n]*\n[^\n]*exit 1/);
    });

    test('packed client connects to the packed brain: flags, exit 1, session.created, cleanup', () => {
      const r = joined(SMOKE);
      const lines = r.split('\n');
      const serve = lines.find((l) => l.includes('"./$BRAIN" serve'));
      expect(serve).toContain('FREEFALL_OWNER_TOKEN="$token"');
      expect(serve).toContain('--host 127.0.0.1 --port "$port"');
      expect(serve).toContain('--provider fake:demo');
      expect(r.indexOf('export SM_DESKTOP_HOME')).toBeGreaterThan(0);
      expect(r.indexOf('export SM_DESKTOP_HOME')).toBeLessThan(r.indexOf(serve));
      const connect = lines.find((l) => l.includes('connect --brain'));
      expect(connect).toContain('FREEFALL_OWNER_TOKEN="$token"');
      expect(connect).toContain(
        '--brain "ws://127.0.0.1:$port/v1/session" --mode dry-run --no-capture --supervised --exit-on-task-end --once 10 ',
      );
      expect(connect).not.toContain('--text');
      expect(r).toMatch(/if \[ "\$code" != 1 \] \|\| ! grep -q 'session\\\.created'[\s\S]*exit 1/);
      expect(r).toMatch(/for _ in \$\(seq 1 \d+\); do/);
      expect(r).toContain('secrets.token_hex(32)');
      expect(r.indexOf('trap stop_brain EXIT')).toBeGreaterThan(-1);
      expect(r.indexOf('trap stop_brain EXIT')).toBeLessThan(r.indexOf('"./$BRAIN" serve'));
      expect(r).not.toMatch(/set -x|(echo|printf)[^\n]*"\$token"/);
    });

    test('publish waits for the whole matrix', () => {
      expect([].concat(publish.needs)).toEqual(['validate', 'build']);
      expect(publish.if).toBeUndefined();
      expect(build['continue-on-error']).toBeUndefined();
    });
  });

  describe('PRD 6447: the Linux and Windows legs run the packed client and brain too', () => {
    const at = (name) => build.steps.findIndex((s) => s.name === name);
    // Backslash-continued lines joined, so a command's flags are matched as one line.
    const joined = (name) => String((build.steps[at(name)] || {}).run).replace(/\\\n\s*/g, '');
    const LINUX = 'Smoke-test packed archive (Linux)';
    const WINDOWS = 'Smoke-test packed archive (Windows)';

    test.each([[LINUX, 'linux'], [WINDOWS, 'win32']])('%s: condition, order and commands', (name, os) => {
      const step = build.steps[at(name)];
      expect(step).toBeDefined();
      expect(step.if).toBe(`matrix.os == '${os}'`);
      expect(step['continue-on-error']).toBeUndefined();
      expect(step['timeout-minutes']).toBeGreaterThan(0);
      expect(at(name)).toBeGreaterThan(at('Pack archive'));
      expect(at(name)).toBeLessThan(at('Upload build artifact'));

      const r = joined(name);
      const lines = r.split('\n');
      expect(r).toContain('set -euo pipefail');
      expect(r).toContain('/out/$ASSET"');
      expect(r).toContain('dir="$(mktemp -d "$tmp/smoke.XXXXXX")"');
      expect(r).toMatch(/"\$archive"[^\n]*"\$dir"\ncd "\$dir"/);

      const serve = lines.find((l) => l.includes('"./$BRAIN" serve'));
      expect(serve).toContain('--host 127.0.0.1 --port "$port"');
      expect(serve).toContain('--provider fake:demo');
      expect(r).toMatch(/SM_DESKTOP_HOME="\$\(mktemp -d [^\n]*export SM_DESKTOP_HOME/);
      expect(r.indexOf('export SM_DESKTOP_HOME')).toBeLessThan(r.indexOf(serve));

      const client = lines.find((l) => l.includes('"./$CLIENT" --fake'));
      expect(client).toContain('--brain "ws://127.0.0.1:$port/v1/session" --mode dry-run --seconds 6 --text ');
      expect(client).toContain('FREEFALL_OWNER_TOKEN="$token" FREEFALL_OWNER_BRAIN="ws://127.0.0.1:$port/v1/session" ');
      expect(client).toMatch(/\|\| code=\$\?$/);
      expect(r.indexOf(client)).toBeGreaterThan(r.indexOf(serve));
      expect(r).toMatch(/if \[ "\$code" != 0 \] \|\| ! grep -q '\^session ' "\$logs\/client\.log"; then[\s\S]*?exit 1\nfi/);

      // The brain is stopped on every exit path.
      for (const t of ['trap stop_brain EXIT', "trap 'exit 130' INT", "trap 'exit 143' TERM"]) {
        expect(r.indexOf(t)).toBeGreaterThan(-1);
        expect(r.indexOf(t)).toBeLessThan(r.indexOf(serve));
      }
    });

    test('the Windows leg ends the launcher and the python it started', () => {
      const r = joined(WINDOWS);
      expect(r).toMatch(/taskkill \/\/PID "\$winpid" \/\/T \/\/F/);
      expect(r).toContain('Stop-Process -Force');
    });

    test('no smoke step prints the owner token', () => {
      const smokes = build.steps.filter((s) => /^Smoke-test/.test(s.name || ''));
      expect(smokes).toHaveLength(3);
      for (const { run } of smokes) {
        expect(run).not.toMatch(/set -x|add-mask/);
        // The token is only made, put in a child's environment, or cut out of a log.
        const rest = run
          .replace(/FREEFALL_OWNER_TOKEN="\$token"/g, '')
          .replace('${text//$token/[token]}', '');
        expect(rest).not.toMatch(/\$\{?token/);
        // Logs reach the job output only through show().
        expect(run.match(/\bcat [^\n]*/g).filter((l) => !/^cat "(\$1|\/proc\/)/.test(l))).toEqual([]);
      }
    });

    test('a new release is tagged at the build commit', () => {
      const create = runOf(publish).replace(/\\\n\s*/g, '').split('\n').find((l) => l.includes('gh release create'));
      expect(create).toContain('--target "$GITHUB_SHA"');
    });
  });
});
