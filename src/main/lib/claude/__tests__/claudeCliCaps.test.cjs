'use strict';

// Run: timeout 120 npx vitest run src/main/lib/claude/__tests__/claudeCliCaps.test.cjs

const assert = require('node:assert/strict');
const {
  headlessPermissionArgs,
  excludeDynamicSectionsArgs,
  ensureCliCapsProbed,
  _setExecFileForTest,
  _resetForTest,
  _setReprobeBackoffMsForTest,
} = require('../claudeCliCaps.cjs');
const claudeBinLib = require('../claudeBin.cjs');

beforeEach(() => {
  _resetForTest();
  _setExecFileForTest(null);
});

test('supported help text → flag args', async () => {
  _setExecFileForTest((_bin, _args, _opts, cb) => {
    cb(null, '--permission-prompts <mode>  Auto-deny prompts headlessly\n');
  });
  const args = await ensureCliCapsProbed();
  assert.deepEqual(args, ['--permission-prompts', 'none']);
  assert.deepEqual(headlessPermissionArgs(), ['--permission-prompts', 'none']);
});

test('unsupported help text → []', async () => {
  _setExecFileForTest((_bin, _args, _opts, cb) => {
    cb(null, '--dangerously-skip-permissions  Bypass permission checks\n');
  });
  const args = await ensureCliCapsProbed();
  assert.deepEqual(args, []);
  assert.deepEqual(headlessPermissionArgs(), []);
});

test('execFile error → []', async () => {
  _setExecFileForTest((_bin, _args, _opts, cb) => {
    cb(new Error('ENOENT'));
  });
  const args = await ensureCliCapsProbed();
  assert.deepEqual(args, []);
  assert.deepEqual(headlessPermissionArgs(), []);
});

test('second call does not re-probe', async () => {
  let calls = 0;
  _setExecFileForTest((_bin, _args, _opts, cb) => {
    calls += 1;
    cb(null, '--permission-prompts <mode>\n');
  });
  const first = await ensureCliCapsProbed();
  const second = await ensureCliCapsProbed();
  assert.deepEqual(first, ['--permission-prompts', 'none']);
  assert.deepEqual(second, ['--permission-prompts', 'none']);
  assert.equal(calls, 1);
  assert.deepEqual(headlessPermissionArgs(), ['--permission-prompts', 'none']);
});

test('a probe error is never cached: an immediate second call still gets [] (within the backoff window), but a call after the backoff window re-probes for real', async () => {
  vi.useFakeTimers();
  try {
    _setReprobeBackoffMsForTest(20);
    let calls = 0;
    _setExecFileForTest((_bin, _args, _opts, cb) => {
      calls += 1;
      cb(new Error('ENOENT'));
    });
    const first = await ensureCliCapsProbed();
    assert.deepEqual(first, []);
    assert.equal(calls, 1);

    // Still inside the backoff window (clock frozen) — must not spawn again.
    vi.advanceTimersByTime(10);
    const second = await ensureCliCapsProbed();
    assert.deepEqual(second, []);
    assert.equal(calls, 1);

    // Past the backoff window and the binary now works — this call must
    // actually re-probe and land a real, cacheable success.
    vi.advanceTimersByTime(20);
    _setExecFileForTest((_bin, _args, _opts, cb) => {
      calls += 1;
      cb(null, '--permission-prompts <mode>\n');
    });
    const third = await ensureCliCapsProbed();
    assert.deepEqual(third, ['--permission-prompts', 'none']);
    assert.equal(calls, 2);

    // The successful result is now cached — a further call must not re-probe.
    const fourth = await ensureCliCapsProbed();
    assert.deepEqual(fourth, ['--permission-prompts', 'none']);
    assert.equal(calls, 2);
  } finally {
    vi.useRealTimers();
  }
});

test('probes via claudeSpawnTarget — the same spawn target real headless spawn sites use — not a bare resolveClaudeBin() call', async () => {
  const spy = vi.spyOn(claudeBinLib, 'claudeSpawnTarget');
  let capturedCommand = null;
  _setExecFileForTest((command, _args, _opts, cb) => {
    capturedCommand = command;
    cb(null, '--permission-prompts <mode>\n');
  });
  await ensureCliCapsProbed();
  expect(spy).toHaveBeenCalledWith('aux', expect.any(String), expect.any(String));
  const target = spy.mock.results[0].value;
  assert.equal(capturedCommand, target.command);
  spy.mockRestore();
});

const EXD = '--exclude-dynamic-system-prompt-sections';

test('exclude-dynamic: [] before any probe', () => {
  assert.deepEqual(excludeDynamicSectionsArgs(), []);
});

test('exclude-dynamic: flag present → flag args, permission args unaffected', async () => {
  let calls = 0;
  _setExecFileForTest((_b, _a, _o, cb) => { calls += 1; cb(null, `${EXD}  Move dynamic sections\n`); });
  assert.deepEqual(await ensureCliCapsProbed(), []);
  assert.deepEqual(excludeDynamicSectionsArgs(), [EXD]);
  assert.deepEqual(headlessPermissionArgs(), []);
  assert.equal(calls, 1);
});

test('exclude-dynamic: flag absent → []', async () => {
  _setExecFileForTest((_b, _a, _o, cb) => cb(null, '--permission-prompts <mode>\n'));
  await ensureCliCapsProbed();
  assert.deepEqual(excludeDynamicSectionsArgs(), []);
});

test('exclude-dynamic: probe error → []', async () => {
  _setExecFileForTest((_b, _a, _o, cb) => cb(new Error('ENOENT')));
  await ensureCliCapsProbed();
  assert.deepEqual(excludeDynamicSectionsArgs(), []);
});

test('both flags present → one probe serves both; fresh copies each call', async () => {
  let calls = 0;
  _setExecFileForTest((_b, _a, _o, cb) => { calls += 1; cb(null, `--permission-prompts <mode>\n${EXD}\n`); });
  const a = await ensureCliCapsProbed();
  a.push('mutated');
  const b = await ensureCliCapsProbed();
  assert.deepEqual(b, ['--permission-prompts', 'none']);
  assert.notEqual(a, b);
  const x = excludeDynamicSectionsArgs(); x.push('m');
  assert.deepEqual(excludeDynamicSectionsArgs(), [EXD]);
  assert.deepEqual(headlessPermissionArgs(), ['--permission-prompts', 'none']);
  assert.equal(calls, 1);
});

test('reset clears the exclude-dynamic result', async () => {
  _setExecFileForTest((_b, _a, _o, cb) => cb(null, `${EXD}\n`));
  await ensureCliCapsProbed();
  assert.deepEqual(excludeDynamicSectionsArgs(), [EXD]);
  _resetForTest();
  assert.deepEqual(excludeDynamicSectionsArgs(), []);
});
