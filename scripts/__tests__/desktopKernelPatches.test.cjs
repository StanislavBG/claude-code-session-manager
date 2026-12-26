/**
 * desktopKernelPatches.test.cjs — scripts/desktop-kernel/apply-patches.cjs.
 * Fixture repos cover exit codes 0/1/2/3 (no network); a coverage test runs
 * patches/v0.3.0 against the real upstream clone when it is present.
 *
 * Run: timeout 300 npx vitest run scripts/__tests__/desktopKernelPatches
 */

'use strict';

import { test, expect, describe, beforeAll, afterAll } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/desktop-kernel/apply-patches.cjs');
const RULES = require('../desktop-kernel/rename-rules.cjs');
const K = require('../desktop-kernel/kernel-src.cjs');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
}

function runScript(args, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

let tmp;
let src;
let patchesRoot;

const GOOD = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-freefall
+sm-desktop
 three
`;
const STALE = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1,3 +1,3 @@
 one
-not-there
+sm-desktop
 three
`;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dk-patches-'));
  src = path.join(tmp, 'upstream');
  fs.mkdirSync(src);
  execFileSync('git', ['init', '-q', src]);
  fs.writeFileSync(path.join(src, 'a.txt'), 'one\nfreefall\nthree\n');
  git(src, 'add', 'a.txt');
  git(src, 'commit', '-q', '-m', 'v1');
  git(src, 'tag', 'v1.0.0');
  patchesRoot = path.join(tmp, 'patches');
  fs.mkdirSync(path.join(patchesRoot, 'v1.0.0'), { recursive: true });
  fs.writeFileSync(path.join(patchesRoot, 'v1.0.0', '0001-good.patch'), GOOD);
  fs.mkdirSync(path.join(patchesRoot, 'v-stale'), { recursive: true });
  fs.writeFileSync(path.join(patchesRoot, 'v-stale', '0001-good.patch'), GOOD);
  fs.writeFileSync(path.join(patchesRoot, 'v-stale', '0002-stale.patch'), STALE);
});

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('apply-patches exit codes (fixture repo)', () => {
  test('0: patches apply into a copy; the given checkout is untouched', () => {
    const out = path.join(tmp, 'out0');
    const r = runScript(['--patches-root', patchesRoot, '--out', out, src, 'v1.0.0']);
    expect(r.code, r.out).toBe(0);
    expect(fs.readFileSync(path.join(out, 'a.txt'), 'utf8')).toContain('sm-desktop');
    expect(fs.readFileSync(path.join(src, 'a.txt'), 'utf8')).toContain('freefall');
    expect(git(src, 'status', '--porcelain')).toBe('');
  });

  test('0 with --check: reports, keeps nothing', () => {
    const r = runScript(['--check', '--patches-root', patchesRoot, src, 'v1.0.0']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('CHECK v1.0.0: 1 patches apply');
    expect(r.out).not.toContain('APPLIED');
    expect(fs.readFileSync(path.join(src, 'a.txt'), 'utf8')).toContain('freefall');
  });

  test('1: stale hunk names the patch and hunk', () => {
    git(src, 'tag', 'v-stale');
    const r = runScript(['--check', '--patches-root', patchesRoot, src, 'v-stale']);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/STALE 0002-stale\.patch a\.txt hunk #1/);
  });

  test('2: no-patches <tag>', () => {
    git(src, 'tag', 'v9.9.9');
    const r = runScript(['--check', '--patches-root', patchesRoot, src, 'v9.9.9']);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('no-patches v9.9.9');
  });

  test('3: not a git checkout', () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const r = runScript(['--check', '--patches-root', patchesRoot, plain, 'v1.0.0']);
    expect(r.code, r.out).toBe(3);
  });

  test('3: checkout not at <tag>', () => {
    fs.writeFileSync(path.join(src, 'b.txt'), 'x\n');
    git(src, 'add', 'b.txt');
    git(src, 'commit', '-q', '-m', 'later');
    try {
      const r = runScript(['--check', '--patches-root', patchesRoot, src, 'v1.0.0']);
      expect(r.code, r.out).toBe(3);
      expect(r.out).toContain('not-at-tag v1.0.0');
    } finally {
      git(src, 'checkout', '-q', 'v1.0.0');
    }
  });

  test('--skip-if-missing prints SKIP and exits 0 on an unreadable source', () => {
    const r = runScript(['--check', '--skip-if-missing', path.join(tmp, 'nope'), 'v1.0.0']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/^SKIP /m);
  });

  test('source defaults to $FREEFALL_SRC', () => {
    const r = runScript(['--check', '--patches-root', patchesRoot, 'v1.0.0'], { FREEFALL_SRC: src });
    expect(r.code, r.out).toBe(0);
  });
});

describe('repo patch set', () => {
  test('patches/v0.3.0 has one patch per Rename-list row', () => {
    const files = K.listPatches('v0.3.0').map((p) => path.basename(p));
    expect(files).toEqual(Object.keys(RULES.PATCHES));
    for (const p of K.listPatches('v0.3.0')) expect(fs.readFileSync(p, 'utf8')).toMatch(/^diff --git /m);
    const all = K.listPatches('v0.3.0').map((p) => fs.readFileSync(p, 'utf8')).join('\n');
    for (const want of ['sm-desktop-brain', 'sm-desktop-linux', 'sm-desktop-windows', 'sm-desktop-mac', RULES.APP_ID, 'consent.json', 'logs_dir', 'data_dir']) {
      expect(all).toContain(want);
    }
  });

  test('THIRD_PARTY_NOTICES/freefall-LICENSE is the MIT notice', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES/freefall-LICENSE'), 'utf8');
    expect(text).toContain('MIT');
    expect(text).toContain('Freefall contributors');
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    expect(pkg.files).toContain('THIRD_PARTY_NOTICES/');
  });
});

// The vitest sandbox rewrites HOME; the clone lives under the real user home.
const CLONE = process.env.FREEFALL_SRC || path.join(os.userInfo().homedir, 'Projects', 'freefall');
const cloneReady = K.readable(CLONE) && K.atTagProblem(CLONE, 'v0.3.0') === null;

describe.skipIf(!cloneReady)('coverage on the real v0.3.0 clone', () => {
  test('every remaining upstream name is allowlisted with a reason', () => {
    const out = path.join(tmp, 'real');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);

    const allow = fs
      .readFileSync(path.join(K.PATCHES_ROOT, 'v0.3.0', 'ALLOWLIST.txt'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.split(' | ').map((s) => s.trim()));
    for (const e of allow) expect(e.length === 3 && e[2].length > 0, e.join(' | ')).toBe(true);
    const allowed = new Set(allow.map(([f, n]) => `${f} :: ${n}`));

    const hits = new Set();
    const walk = (rel) => {
      const abs = path.join(out, rel);
      if (!fs.existsSync(abs)) return;
      if (fs.statSync(abs).isDirectory()) {
        for (const c of fs.readdirSync(abs)) walk(path.join(rel, c));
        return;
      }
      const text = fs.readFileSync(abs, 'utf8');
      for (const n of RULES.UPSTREAM_NAMES) if (text.includes(n)) hits.add(`${rel} :: ${n}`);
    };
    RULES.COVERAGE_PATHS.forEach(walk);

    const unlisted = [...hits].filter((h) => !allowed.has(h));
    const stale = [...allowed].filter((a) => !hits.has(a));
    expect(unlisted, 'upstream names left without an ALLOWLIST entry').toEqual([]);
    expect(stale, 'ALLOWLIST entries that match nothing').toEqual([]);
  });

  test('cherry-pick 0007-pipewire-framerate-cosmic widens the framerate max to 360/1', () => {
    const out = path.join(tmp, 'real-pw');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const pw = fs.readFileSync(path.join(out, 'clients/linux/src/pw.rs'), 'utf8');
    expect(pw).toContain('num: 360');
    expect(pw).toContain('Fraction { num: 5, denom: 1 }');
    expect(pw).not.toContain('Fraction { num: 30, denom: 1 }');
  });

  test('0008-supervised-drive lets --mode drive --supervised run with a stdio confirm relay', () => {
    const out = path.join(tmp, 'real-drive');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const runner = fs.readFileSync(path.join(out, 'clients/core/src/runner.rs'), 'utf8');
    expect(runner).toContain('"--supervised" => a.supervised = true');
    expect(runner).toContain('drive mode needs the app\'s consent flow, which this headless client does not have');
    expect(runner).toContain('dry-run|background|guide|drive');
    expect(runner).toContain('ConfirmPolicy::Stdio');
    const relay = fs.readFileSync(path.join(out, 'clients/core/src/sm_confirm.rs'), 'utf8');
    expect(relay).toContain('SM-CONFIRM ');
    expect(relay).toContain('{"confirm_id":"c1","summary":"press #2 (button \\"Delete\\")","countdown_s":60}');
    const session = fs.readFileSync(path.join(out, 'clients/core/src/session.rs'), 'utf8');
    expect(session).toContain('ConfirmPolicy::Stdio =>');
  });

  test('0013-supervised-stop accepts Session Manager as the stop of a supervised run', () => {
    expect(Object.keys(RULES.PATCHES).at(-1)).toBe('0013-supervised-stop.patch');
    const out = path.join(tmp, 'real-supervised-stop');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const relay = fs.readFileSync(path.join(out, 'clients/core/src/sm_confirm.rs'), 'utf8');
    expect(relay).toContain('pub fn supervisor_gone() -> bool');
    expect(relay).toContain('ended.store(true, Ordering::SeqCst);');
    const monitor = fs.readFileSync(path.join(out, 'clients/linux/src/monitor.rs'), 'utf8');
    expect(monitor).toContain('pub fn supervised_by(mut self, gone: fn() -> bool) -> ChannelMonitor');
    const lib = fs.readFileSync(path.join(out, 'clients/linux/src/lib.rs'), 'utf8');
    expect(lib).toContain('None if supervisor.is_some() || mode.posts_nothing() => ChannelMonitor::idle()');
    // Only a supervised run starts the stdin reader, and before the backends.
    const run = lib.slice(lib.indexOf('pub fn run_real('), lib.indexOf('pub fn user_monitor('));
    expect(run).toMatch(/if a\.supervised \{\s*sm_confirm::stdin_lines\(\);\s*Some\(sm_confirm::supervisor_gone\)/);
    expect(run.indexOf('stdin_lines()')).toBeLessThan(run.indexOf('real_backends('));
    expect(lib.match(/stdin_lines\(\)/g)).toHaveLength(1);
    // Unsupervised runs are still refused with the same words.
    expect(lib).toContain('mode needs a way to stop the agent (Esc twice on X11, a bound stop shortcut on Wayland), and none is available');
  });

  test('0009-uinput-drive-input falls back to ScreenCast + /dev/uinput without RemoteDesktop', () => {
    const out = path.join(tmp, 'real-uinput');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const uinput = fs.readFileSync(path.join(out, 'clients/linux/src/uinput.rs'), 'utf8');
    expect(uinput).toContain('pub struct UinputInput');
    expect(uinput).toContain('impl Input for UinputInput');
    expect(uinput).toContain('err.contains("UnknownMethod") || err.contains("No such interface")');
    expect(uinput).toContain('format!("drive mode has no input: no RemoteDesktop portal; {open_err}")');
    expect(uinput).toContain('.map_err(|err| format!("{UINPUT_PATH}: {err}"))');
    expect(uinput).toContain('#[cfg(target_pointer_width = "32")]');
    expect(uinput).toContain('fn uinput_explicit_shift_held_across_a_capital()');
    const lib = fs.readFileSync(path.join(out, 'clients/linux/src/lib.rs'), 'utf8');
    expect(lib).toContain('pub mod uinput;');
    expect(lib).toContain('crate::uinput::remote_desktop_missing(&err)');
    expect(lib).toContain('portal_dbus::Portal::connect()?.start(target.is_some(), false)?');
    expect(lib).toContain('crate::uinput::open().map_err(|e| crate::uinput::no_input(&e))?');
    expect(lib).not.toContain('NO_INPUT');
  });

  test('0010-screencast-restore-and-wait-line persists the pick and prints SM-PORTAL-WAIT', () => {
    expect(cloneReady).toBe(true);
    const patch = fs.readFileSync(path.join(K.PATCHES_ROOT, 'v0.3.0', '0010-screencast-restore-and-wait-line.patch'), 'utf8');
    expect(patch).toContain('persist_mode');
    expect(patch).toContain('"SM-PORTAL-WAIT"');
    const out = path.join(tmp, 'real-restore');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('0010-screencast-restore-and-wait-line.patch');
    const rt = fs.readFileSync(path.join(out, 'clients/linux/src/restore_token.rs'), 'utf8');
    expect(rt).toContain('pub const WAIT_LINE: &str = "SM-PORTAL-WAIT";');
    expect(rt).toContain('o.insert("persist_mode", Value::from(PERSIST_MODE));');
    expect(rt).toContain('.join("data")');
    const portal = fs.readFileSync(path.join(out, 'clients/linux/src/portal_dbus.rs'), 'utf8');
    expect(portal).toContain('fn start_inner(');
    expect(portal).toContain('rt::persist_options(sc_version, token.as_deref())');
    expect(portal).toContain('"org.freedesktop.portal.Session"');
    expect(fs.readFileSync(path.join(out, 'clients/linux/src/lib.rs'), 'utf8')).toContain('pub mod restore_token;');
    expect(fs.readFileSync(path.join(out, 'clients/linux/src/uinput.rs'), 'utf8')).toContain('fn uinput_unshifted_key_releases_implicit_shift()');
  });

  test('0011-mac-supervised-run gives the Swift connect command the supervised contract', () => {
    const out = path.join(tmp, 'real-mac');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const read = (rel) => fs.readFileSync(path.join(out, rel), 'utf8');
    const core = read('app/Sources/FreefallCore/SMSupervised.swift');
    expect(core).toContain('public static let prefix = "SM-CONFIRM "');
    expect(core).not.toMatch(/import (AppKit|FreefallClient)/);
    expect(read('app/Tests/FreefallCoreTests/SMSupervisedTests.swift')).toContain('@Suite struct SMSupervisedTests');

    const main = read('app/Sources/freefall-client/main.swift');
    expect(main).toMatch(/let flagNames: Set<String> = \[[^\]]*"supervised"[^\]]*"exit-on-task-end"[^\]]*\]/);

    const connect = read('app/Sources/freefall-client/Connect.swift');
    // The confirm line is flushed right after it is printed.
    expect(connect).toMatch(/SMConfirmRelay\(\s*emit: \{ line in\s*print\(line\)\s*fflush\(stdout\)\s*\}/);
    expect(connect).toContain('environment["FREEFALL_OWNER_TOKEN"], !token.isEmpty { cfg.ownerToken = token }');
    // The token is only ever assigned, never logged.
    expect(connect.match(/\btoken\b/g)).toHaveLength(3);
    expect(connect).toContain('args.flags.contains("supervised")');
    expect(connect).toContain('args.flags.contains("exit-on-task-end")');
    // --once alone may bound the run (the workflow smoke test does that); a blank --text is refused.
    expect(connect).toMatch(/if let text = args\.options\["text"\] \{\s*if text\.trimmingCharacters\(in: \.whitespacesAndNewlines\)\.isEmpty \{ fail\(/);
    expect(connect).toMatch(/\} else if args\.options\["once"\]\.flatMap\(Double\.init\) == nil \{\s*fail\("--exit-on-task-end needs --text or --once"\)/);
    expect(connect).toContain('if cfg.mode == .drive && !cfg.driveConsent { fail(');
    expect(connect).toContain('print(stamp + (supervised ? SMSupervised.oneLine(m) : m))');
    // --supervised never approves by itself: autoConfirm still comes from --confirm only.
    expect(connect.match(/autoConfirm\s*=/g)).toHaveLength(1);
    expect(connect).toContain('if let c = args.options["confirm"] { cfg.autoConfirm = (c == "yes") }');
    // Without --exit-on-task-end a disconnect exits as upstream does.
    expect(connect).toContain('exit(why.contains("1000") ? 0 : 3)');

    // The relay is asked before the overlay and the autoConfirm policy.
    const session = read('app/Sources/FreefallClient/ClientSession.swift');
    const confirm = session.slice(session.indexOf('func confirm(_ r: ConfirmRequest)'));
    expect(confirm.indexOf('config.confirmRelay')).toBeGreaterThan(0);
    expect(confirm.indexOf('config.confirmRelay')).toBeLessThan(confirm.indexOf('config.autoConfirm'));
    expect(confirm).toContain('approved: approved && !self.stopped');
  });

  test('0012-mac-permissions adds doctor --json and permissions --request', () => {
    const out = path.join(tmp, 'real-mac-permissions');
    const r = runScript(['--out', out, CLONE, 'v0.3.0']);
    expect(r.code, r.out).toBe(0);
    const read = (rel) => fs.readFileSync(path.join(out, rel), 'utf8');

    const core = read('app/Sources/FreefallCore/SMPermissions.swift');
    const keys = [...core.matchAll(/^ {4}public var (\w+): Bool$/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual(['accessibility', 'listen_input', 'post_events', 'screen_recording']);
    expect(core).toContain('encoder.outputFormatting = [.sortedKeys]');
    expect(core).not.toMatch(/import (AppKit|FreefallClient)/);
    const swiftTest = read('app/Tests/FreefallCoreTests/SMPermissionsTests.swift');
    expect(swiftTest).toContain('@Suite struct SMPermissionsTests');
    for (const k of keys) expect(swiftTest).toContain(`"${k}":`);

    const main = read('app/Sources/freefall-client/main.swift');
    expect(main).toMatch(/let flagNames: Set<String> = \[[^\]]*"json"[^\]]*"request"[^\]]*\]/);
    expect(main).toContain('case "doctor":\n    Doctor.run(json: args.flags.contains("json"))');
    expect(main).toContain('case "permissions":\n    Permissions.run(request: args.flags.contains("request"))');
    expect(main).toMatch(/^ {2}permissions {2}/m);

    const connect = read('app/Sources/freefall-client/Connect.swift');
    const doctor = connect.slice(connect.indexOf('enum Doctor {'), connect.indexOf('enum Permissions {'));
    const permissions = connect.slice(connect.indexOf('enum Permissions {'));
    // doctor asks for nothing, and --json returns before the text report.
    expect(doctor).not.toMatch(/CGRequest|prompt: true/);
    expect(doctor.indexOf('if json {')).toBeGreaterThan(0);
    expect(doctor.indexOf('if json {')).toBeLessThan(doctor.indexOf('line("Screen Recording"'));
    // Each request runs only when its own check says it is missing.
    expect(permissions).toContain('if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }');
    expect(permissions).toContain('if !AXPermission.trusted { _ = AXPermission.check(prompt: true) }');
    expect(permissions).toContain('if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }');
    expect(permissions).toContain('if !CGPreflightListenEventAccess() { _ = CGRequestListenEventAccess() }');
    expect(permissions).not.toMatch(/AVCaptureDevice|AVAudio/);
    expect(read('app/Sources/FreefallClient/AX.swift')).toContain('AXIsProcessTrustedWithOptions([key: prompt] as CFDictionary)');
  });
});

test('run() --out moves the patched copy into place and leaves no temp copy', () => {
  const dest = path.join(tmp, 'moved-out');
  const logs = [];
  const code = require('../desktop-kernel/apply-patches.cjs').run(
    ['--patches-root', patchesRoot, '--out', dest, src, 'v1.0.0'],
    { log: (m) => logs.push(m), error: (m) => logs.push(m) },
  );
  expect(code).toBe(0);
  expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toContain('sm-desktop');
  expect(fs.existsSync(path.join(dest, '.git'))).toBe(false);
});

test('moveTree falls back to copy+remove on EXDEV (cross-device safe)', () => {
  const { moveTree } = require('../desktop-kernel/apply-patches.cjs');
  const a = fs.mkdtempSync(path.join(tmp, 'mt-src-'));
  fs.writeFileSync(path.join(a, 'f.txt'), 'hi');
  const b = path.join(tmp, 'mt-dest');
  const exdev = { ...fs, renameSync: () => { const e = new Error('xdev'); e.code = 'EXDEV'; throw e; } };
  moveTree(a, b, exdev);
  expect(fs.readFileSync(path.join(b, 'f.txt'), 'utf8')).toBe('hi');
  expect(fs.existsSync(a)).toBe(false);
});
