'use strict';
// Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/pendingSettles.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../pendingSettles.cjs');
const { pendingSettlesPath } = require('../../scheduler/schedulerPaths.cjs');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-01T10:00:00Z');
const A = { cwd: '/p', epicId: 'e1' };
const MESSAGE = { prompt: 'late check failed', needsChat: true };

let home;
let prevHome;
let errors;
beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-settles-'));
  process.env.SM_SCHEDULER_HOME = home;
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  errors = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  vi.useRealTimers();
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const onDisk = () => JSON.parse(fs.readFileSync(pendingSettlesPath(), 'utf8'));

describe('add', () => {
  it('has the entry on disk, due at once, when it returns the token', () => {
    const token = store.add(A);
    assert.equal(typeof token, 'string');
    assert.equal(pendingSettlesPath(), path.join(home, 'pending-settles.json'));
    assert.deepEqual(onDisk(), {
      version: 1, entries: [{ ...A, token, addedAt: T0, dueAt: T0, attempts: 0 }],
    });
    assert.deepEqual(store.due(T0), [{ ...A, token, attempts: 0, undelivered: null }]);
  });

  it('keeps one entry per cwd and epicId', () => {
    const first = store.add(A);
    const second = store.add(A);
    store.add({ ...A, epicId: 'e2' });
    store.add({ ...A, cwd: '/q' });
    assert.notEqual(first, second);
    assert.deepEqual(
      store.due(T0).map((e) => [e.cwd, e.epicId]).sort(),
      [['/p', 'e1'], ['/p', 'e2'], ['/q', 'e1']],
    );
    assert.equal(store.due(T0).find((e) => e.cwd === '/p' && e.epicId === 'e1').token, second);
  });

  it('resets attempts and the due time but keeps an undelivered prompt', () => {
    store.retryLater({ ...A, token: store.add(A), undelivered: MESSAGE });
    assert.deepEqual(store.due(T0), []);
    const token = store.add(A);
    assert.deepEqual(store.due(T0), [{ ...A, token, attempts: 0, undelivered: MESSAGE }]);
  });

  it('refuses a missing cwd or epicId', () => {
    assert.throws(() => store.add({ cwd: '/p' }), TypeError);
    assert.throws(() => store.add({ epicId: 'e1' }), TypeError);
  });
});

describe('done', () => {
  it('removes only the entry it names', () => {
    const token = store.add(A);
    store.add({ ...A, epicId: 'e2' });
    store.done({ ...A, token });
    assert.deepEqual(store.due(T0).map((e) => e.epicId), ['e2']);
  });
});

describe('a stale token', () => {
  it('changes nothing in done or retryLater', () => {
    const old = store.add(A);
    store.add(A);
    const before = onDisk();
    store.done({ ...A, token: old });
    store.done({ ...A, token: undefined });
    assert.deepEqual(store.retryLater({ ...A, token: old, undelivered: MESSAGE }), { gaveUp: false });
    assert.deepEqual(onDisk(), before);
  });
});

describe('retryLater', () => {
  it('counts an attempt and is due one hour later', () => {
    const token = store.add(A);
    vi.setSystemTime(T0 + 1000);
    assert.deepEqual(store.retryLater({ ...A, token }), { gaveUp: false });
    assert.deepEqual(store.due(T0 + 1000 + HOUR - 1), []);
    assert.deepEqual(store.due(T0 + 1000 + HOUR), [{ ...A, token, attempts: 1, undelivered: null }]);
  });

  it('gives up and removes the entry at MAX_ATTEMPTS', () => {
    assert.equal(store.MAX_ATTEMPTS, 5);
    const token = store.add(A);
    const answers = Array.from({ length: 5 }, () => store.retryLater({ ...A, token }).gaveUp);
    assert.deepEqual(answers, [false, false, false, false, true]);
    assert.deepEqual(onDisk().entries, []);
  });

  it('stores undelivered, keeps it when not given, and replaces it when given', () => {
    const token = store.add(A);
    const stored = () => store.due(T0 + HOUR)[0].undelivered;
    store.retryLater({ ...A, token, undelivered: MESSAGE });
    assert.deepEqual(stored(), MESSAGE);
    store.retryLater({ ...A, token });
    assert.deepEqual(stored(), MESSAGE);
    store.retryLater({ ...A, token, undelivered: { prompt: 'newer', needsChat: false } });
    assert.deepEqual(stored(), { prompt: 'newer', needsChat: false });
  });
});

describe('onlyPassedChecks', () => {
  it('is stored only when true, and survives a new add', () => {
    store.add(A);
    store.setUndelivered({ ...A, undelivered: { ...MESSAGE, onlyPassedChecks: true } });
    store.add(A);
    assert.deepEqual(store.undeliveredFor(A), { ...MESSAGE, onlyPassedChecks: true });
    store.setUndelivered({ ...A, undelivered: { ...MESSAGE, onlyPassedChecks: false } });
    assert.deepEqual(store.undeliveredFor(A), MESSAGE);
  });
});

describe('the store file', () => {
  it('reads as empty when missing or corrupt, and add works again', () => {
    assert.deepEqual(store.due(T0), []);
    for (const bad of ['{ torn', '[]', '{"version":1,"entries":[null,{"cwd":"/p"}]}']) {
      fs.writeFileSync(pendingSettlesPath(), bad);
      assert.deepEqual(store.due(T0), []);
      store.done({ ...A, token: 'x' });
      assert.deepEqual(store.retryLater({ ...A, token: 'x' }), { gaveUp: false });
    }
    const token = store.add(A);
    assert.equal(store.due(T0)[0].token, token);
  });

  it('drops an entry older than 30 days', () => {
    store.add(A);
    assert.equal(store.due(T0 + 30 * DAY).length, 1);
    assert.deepEqual(store.due(T0 + 30 * DAY + 1), []);
    vi.setSystemTime(T0 + 31 * DAY);
    store.add({ ...A, epicId: 'e2' });
    assert.deepEqual(onDisk().entries.map((e) => e.epicId), ['e2']);
  });

  it('logs a failed write without throwing; add still returns a token', () => {
    // A file where the store's folder should be makes every write fail.
    process.env.SM_SCHEDULER_HOME = path.join(home, 'blocked');
    fs.writeFileSync(process.env.SM_SCHEDULER_HOME, '');
    errors.mockClear();
    assert.equal(typeof store.add(A), 'string');
    assert.ok(errors.mock.calls.some((c) => /pendingSettles\] .*write/.test(String(c[0]))));
  });
});
