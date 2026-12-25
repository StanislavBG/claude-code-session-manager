'use strict';
// Run: timeout 120 npx vitest run src/main/lib/scheduler/__tests__/heldSchedulerTurns.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MOD = path.resolve(__dirname, '../heldSchedulerTurns.cjs');
const PATHS = path.resolve(__dirname, '../schedulerPaths.cjs');

function freshModule() {
  vi.resetModules();
  delete require.cache[MOD];
  return require(MOD);
}

const HOLD = { reason: 'usage', detail: '5h window at 92% ≥ pause above 90%', window: 'five_hour', percent: 92, threshold: 90, resetsAt: null };

let home;
let prevHome;
beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'held-turns-'));
  process.env.SM_SCHEDULER_HOME = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function storeFile() { return require(PATHS).heldSchedulerTurnsPath(); }

describe('heldSchedulerTurnsPath', () => {
  it('lives under SM_SCHEDULER_HOME', () => {
    assert.equal(storeFile(), path.join(home, 'held-scheduler-turns.json'));
  });
});

describe('hold provider', () => {
  it('returns null with no provider, the hold with one, null when it throws', () => {
    const m = freshModule();
    assert.equal(m.currentHold(), null);
    m.setHoldProvider(() => HOLD);
    assert.deepEqual(m.currentHold(), HOLD);
    m.setHoldProvider(() => { throw new Error('boom'); });
    assert.equal(m.currentHold(), null);
    m.setHoldProvider(() => undefined);
    assert.equal(m.currentHold(), null);
  });
});

describe('defer', () => {
  it('stores an entry atomically and dedupes tabId+kind+prompt', () => {
    const m = freshModule();
    const a = m.defer({ tabId: 't1', prompt: 'digest A', kind: 'settle-digest', sessionId: 's1', cwd: '/p', hold: HOLD });
    const b = m.defer({ tabId: 't1', prompt: 'digest A', kind: 'settle-digest', hold: HOLD });
    assert.equal(b.id, a.id);
    m.defer({ tabId: 't1', prompt: 'digest A', kind: 'job-notice', hold: HOLD });
    m.defer({ tabId: 't2', prompt: 'digest A', kind: 'settle-digest', hold: HOLD });
    const file = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    assert.equal(file.version, 1);
    assert.equal(file.entries.length, 3);
    const first = file.entries[0];
    assert.equal(first.tabId, 't1');
    assert.equal(first.sessionId, 's1');
    assert.equal(first.cwd, '/p');
    assert.equal(first.holdReason, 'usage');
    assert.equal(first.holdDetail, HOLD.detail);
    assert.ok(!Number.isNaN(Date.parse(first.heldAt)));
    assert.deepEqual(m.summary(), { count: 3, tabs: ['t1', 't2'] });
  });
});

describe('summary', () => {
  it('lists unique tab ids oldest-held first, at most 20', () => {
    const m = freshModule();
    const entries = [
      { id: 'e1', tabId: 'late', prompt: 'p', kind: 'job-notice', heldAt: '2026-11-24T12:00:00Z' },
      { id: 'e2', tabId: 'early', prompt: 'p', kind: 'job-notice', heldAt: '2026-11-24T10:00:00Z' },
      { id: 'e3', tabId: 'late', prompt: 'q', kind: 'job-notice', heldAt: '2026-11-24T09:00:00Z' },
    ];
    for (let i = 0; i < 25; i += 1) {
      entries.push({ id: `x${i}`, tabId: `tab${i}`, prompt: 'p', kind: 'job-notice', heldAt: `2026-11-25T${String(i).padStart(2, '0')}:00:00Z` });
    }
    fs.writeFileSync(storeFile(), JSON.stringify({ version: 1, entries }));
    const sum = m.summary();
    assert.equal(sum.count, 28);
    assert.ok(Array.isArray(sum.tabs));
    assert.equal(sum.tabs.length, 20);
    assert.deepEqual(sum.tabs.slice(0, 3), ['late', 'early', 'tab0']);
    assert.equal(sum.tabs[19], 'tab17');
  });
});

describe('restart', () => {
  it('a fresh module instance reads back held entries', () => {
    const m1 = freshModule();
    m1.defer({ tabId: 't1', prompt: 'p1', kind: 'job-notice', hold: HOLD });
    const m2 = freshModule();
    assert.notEqual(m1, m2);
    assert.deepEqual(m2.summary(), { count: 1, tabs: ['t1'] });
  });

  it('a corrupt or missing file reads as empty', async () => {
    const m = freshModule();
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
    fs.writeFileSync(storeFile(), '{not json');
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
    fs.writeFileSync(storeFile(), JSON.stringify({ version: 1, entries: 'nope' }));
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
    assert.deepEqual(await m.drain({ send: async () => ({ disposition: 'queued' }) }), []);
  });
});

describe('buildCoalescedPrompt / drain', () => {
  it('sends one coalesced prompt per tab, oldest first, and removes on accept', async () => {
    const m = freshModule();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-24T10:00:00Z'));
      m.defer({ tabId: 't1', prompt: 'first', kind: 'job-notice', sessionId: 's1', cwd: '/p', hold: HOLD });
      vi.setSystemTime(new Date('2026-11-24T10:01:00Z'));
      m.defer({ tabId: 't1', prompt: 'second', kind: 'settle-digest', hold: HOLD });
      vi.setSystemTime(new Date('2026-11-24T10:02:00Z'));
      m.defer({ tabId: 't1', prompt: 'third', kind: 'auto-start-follow-up', hold: HOLD });
    } finally {
      vi.useRealTimers();
    }
    // Shuffle the on-disk order: delivery must follow heldAt, not file order.
    const file = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    file.entries.reverse();
    fs.writeFileSync(storeFile(), JSON.stringify(file));

    const calls = [];
    const res = await m.drain({ send: async (tabId, prompt, extra) => { calls.push({ tabId, prompt, extra }); return { disposition: 'started' }; } });
    assert.equal(calls.length, 1);
    const { prompt, extra } = calls[0];
    assert.ok(prompt.startsWith('The usage hold kept 3 scheduler message(s) for this session while automatic work was paused. They are delivered now, oldest first.'));
    const i1 = prompt.indexOf('--- 1 of 3 ---\nfirst');
    const i2 = prompt.indexOf('--- 2 of 3 ---\nsecond');
    const i3 = prompt.indexOf('--- 3 of 3 ---\nthird');
    assert.ok(i1 > 0 && i2 > i1 && i3 > i2, prompt);
    assert.deepEqual(extra, { origin: 'scheduler', heldBatch: true, sessionId: 's1', cwd: '/p' });
    assert.deepEqual(res, [{ tabId: 't1', delivered: 3, dropped: 0 }]);
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
  });

  it('one entry still gets the header', () => {
    const m = freshModule();
    const out = m.buildCoalescedPrompt([{ prompt: 'only', heldAt: '2026-11-24T10:00:00Z' }]);
    assert.ok(out.startsWith('The usage hold kept 1 scheduler message(s)'));
    assert.ok(out.includes('--- 1 of 1 ---\nonly'));
  });

  for (const disposition of ['refused', 'unconfirmed', 'held']) {
    it(`keeps entries when send resolves '${disposition}'`, async () => {
      const m = freshModule();
      m.defer({ tabId: 't1', prompt: 'p1', kind: 'job-notice', hold: HOLD });
      const res = await m.drain({ send: async () => ({ disposition }) });
      assert.deepEqual(res, [{ tabId: 't1', delivered: 0, dropped: 0 }]);
      assert.deepEqual(m.summary(), { count: 1, tabs: ['t1'] });
    });
  }

  it('hold returns mid-drain: the originals stay, no coalesced entry, then one un-nested delivery', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', hold: HOLD });
    m.defer({ tabId: 't1', prompt: 'b', kind: 'settle-digest', hold: HOLD });
    m.defer({ tabId: 't1', prompt: 'c', kind: 'auto-start-follow-up', hold: HOLD });
    const before = JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries.map((e) => e.id).sort();
    const res = await m.drain({ send: async () => ({ disposition: 'held', reason: 'usage' }) });
    assert.deepEqual(res, [{ tabId: 't1', delivered: 0, dropped: 0 }]);
    const left = JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries;
    assert.deepEqual(left.map((e) => e.id).sort(), before);
    assert.ok(left.every((e) => !e.prompt.includes('The usage hold kept')));
    const calls = [];
    await m.drain({ send: async (tabId, prompt) => { calls.push(prompt); return { disposition: 'started' }; } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].split('The usage hold kept').length - 1, 1);
    assert.ok(calls[0].includes('--- 3 of 3 ---\nc'));
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
  });

  it('keeps entries when send throws', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'p1', kind: 'job-notice', hold: HOLD });
    await m.drain({ send: async () => { throw new Error('x'); } });
    assert.deepEqual(m.summary(), { count: 1, tabs: ['t1'] });
  });

  it('isStillNeeded=false drops without sending', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'stale', kind: 'job-notice', hold: HOLD });
    m.defer({ tabId: 't1', prompt: 'live', kind: 'job-notice', hold: HOLD });
    m.defer({ tabId: 't2', prompt: 'stale2', kind: 'job-notice', hold: HOLD });
    const calls = [];
    const res = await m.drain({
      send: async (tabId, prompt) => { calls.push({ tabId, prompt }); return { disposition: 'queued' }; },
      isStillNeeded: (e) => !e.prompt.startsWith('stale'),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tabId, 't1');
    assert.ok(calls[0].prompt.includes('live') && !calls[0].prompt.includes('stale'));
    const byTab = Object.fromEntries(res.map((r) => [r.tabId, r]));
    assert.deepEqual(byTab.t1, { tabId: 't1', delivered: 1, dropped: 1 });
    assert.deepEqual(byTab.t2, { tabId: 't2', delivered: 0, dropped: 1 });
    assert.deepEqual(m.summary(), { count: 0, tabs: [] });
  });

  it('keeps entries deferred during a drain, and is single-flight', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'p1', kind: 'job-notice', hold: HOLD });
    let release;
    const gate = new Promise((r) => { release = r; });
    let sends = 0;
    const send = async () => { sends += 1; await gate; return { disposition: 'started' }; };
    const d1 = m.drain({ send });
    const d2 = m.drain({ send });
    await new Promise((r) => setImmediate(r));
    m.defer({ tabId: 't1', prompt: 'p2-late', kind: 'job-notice', hold: HOLD });
    release();
    const [r1, r2] = await Promise.all([d1, d2]);
    assert.equal(sends, 1);
    assert.deepEqual(r1, r2);
    const left = JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries;
    assert.deepEqual(left.map((e) => e.prompt), ['p2-late']);
  });

  it('timeout then late ack: entries stamped, skipped, confirmLateDelivery removes exactly them', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', hold: HOLD });
    m.defer({ tabId: 't2', prompt: 'b', kind: 'job-notice', hold: HOLD });
    let n = 0;
    const calls = [];
    const send = async (tabId) => {
      calls.push(tabId);
      n += 1;
      return tabId === 't1' ? { disposition: 'unconfirmed', reason: 'timeout', requestId: `rq-${n}` } : { disposition: 'unconfirmed', reason: 'no-window' };
    };
    await m.drain({ send });
    const file = JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries;
    const a = file.find((e) => e.prompt === 'a');
    const b = file.find((e) => e.prompt === 'b');
    assert.equal(a.lastAttempt.requestId, 'rq-1');
    assert.ok(!Number.isNaN(Date.parse(a.lastAttempt.at)));
    assert.equal(b.lastAttempt, undefined);
    assert.equal(m.confirmLateDelivery('rq-unknown'), 0);
    assert.equal(m.confirmLateDelivery('rq-1'), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries.map((e) => e.prompt), ['b']);
    calls.length = 0;
    await m.drain({ send: async (tabId) => { calls.push(tabId); return { disposition: 'queued' }; } });
    assert.deepEqual(calls, ['t2']);
  });

  it('timeout and no ack: skipped during the grace, resent once after it', async () => {
    const m = freshModule();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-24T10:00:00Z'));
      m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', hold: HOLD });
      const calls = [];
      const lost = async (tabId) => { calls.push(tabId); return { disposition: 'unconfirmed', reason: 'timeout', requestId: 'rq-x' }; };
      await m.drain({ send: lost });
      assert.equal(calls.length, 1);
      vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS - 1000);
      assert.deepEqual(await m.drain({ send: lost }), []);
      assert.equal(calls.length, 1);
      vi.advanceTimersByTime(2000);
      const ok = async (tabId) => { calls.push(tabId); return { disposition: 'queued' }; };
      assert.deepEqual(await m.drain({ send: ok }), [{ tabId: 't1', delivered: 1, dropped: 0 }]);
      assert.equal(calls.length, 2);
      assert.deepEqual(await m.drain({ send: ok }), []);
      assert.equal(calls.length, 2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('unconfirmed first sends and refusals', () => {
  const stored = () => JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries;
  const T0 = new Date('2026-11-24T10:00:00Z');
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
  afterEach(() => { vi.useRealTimers(); });

  /** A send that records its calls and always resolves `result`. */
  function recorder(result) {
    const calls = [];
    const send = async (tabId, prompt, extra) => { calls.push({ tabId, prompt, extra }); return result; };
    return { calls, send };
  }

  it('defer with attempt.requestId stamps at once; a late ack removes only that entry', () => {
    const m = freshModule();
    const e = m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', reason: 'unconfirmed-send', attempt: { requestId: 'rq-1' } });
    m.defer({ tabId: 't1', prompt: 'b', kind: 'job-notice', hold: HOLD });
    assert.deepEqual(e.lastAttempt, { requestId: 'rq-1', at: T0.toISOString() });
    assert.deepEqual(stored()[0].lastAttempt, e.lastAttempt);
    assert.equal(m.confirmLateDelivery('rq-1'), 1);
    assert.deepEqual(stored().map((x) => x.prompt), ['b']);
  });

  it('defer with attempt.requestId: drain skips it for the grace, then resends once', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', reason: 'unconfirmed-send', attempt: { requestId: 'rq-1' } });
    const { calls, send } = recorder({ disposition: 'started' });
    vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS - 1);
    assert.deepEqual(await m.drain({ send }), []);
    vi.advanceTimersByTime(1);
    assert.deepEqual(await m.drain({ send }), [{ tabId: 't1', delivered: 1, dropped: 0 }]);
    assert.equal(calls.length, 1);
    assert.equal(m.summary().count, 0);
  });

  it('defer of a message already held stamps the existing entry and marks it unconfirmed', () => {
    const m = freshModule();
    const a = m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', hold: HOLD });
    vi.advanceTimersByTime(1000);
    const b = m.defer({ tabId: 't1', prompt: 'a', kind: 'job-notice', reason: 'unconfirmed-send', attempt: { requestId: 'rq-2' } });
    assert.equal(b.id, a.id);
    const [e] = stored();
    assert.equal(stored().length, 1);
    assert.deepEqual(e.lastAttempt, { requestId: 'rq-2', at: new Date().toISOString() });
    assert.ok(m.buildCoalescedPrompt([e]).includes('may be repeats'));
  });

  it('unconfirmed-send without a requestId is delivered by the next drain', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', reason: 'unconfirmed-send' });
    const { calls, send } = recorder({ disposition: 'queued' });
    assert.deepEqual(await m.drain({ send }), [{ tabId: 't1', delivered: 1, dropped: 0 }]);
    assert.ok(!calls[0].prompt.includes('usage hold'));
    assert.ok(calls[0].prompt.includes('could not be confirmed as delivered earlier and may be repeats'));
  });

  it('the header blames the usage hold only when it held every message', async () => {
    const m = freshModule();
    m.defer({ tabId: 'all-held', prompt: 'a', hold: HOLD });
    m.defer({ tabId: 'all-held', prompt: 'b' });
    m.defer({ tabId: 'mixed', prompt: 'a', hold: HOLD });
    m.defer({ tabId: 'mixed', prompt: 'b', reason: 'unconfirmed-send' });
    const { calls, send } = recorder({ disposition: 'queued' });
    await m.drain({ send });
    const [held, mixed] = calls.map((c) => c.prompt);
    assert.ok(held.startsWith('The usage hold kept 2 scheduler message(s)'));
    assert.ok(!held.includes('may be repeats'));
    assert.ok(!mixed.includes('usage hold'));
    assert.ok(mixed.includes('may be repeats') && mixed.includes('--- 2 of 2 ---\nb'));
  });

  const TARGET = { sessionId: 's1', cwd: '/p' };
  for (const [reason, target, dropped] of [
    ['completed', {}, 1],
    ['unknown-target', TARGET, 1],
    ['unknown-target', { sessionId: 's1' }, 0],
    ['unknown-target', { cwd: '/p' }, 0],
    ['terminal-attached', TARGET, 0],
    [undefined, TARGET, 0],
  ]) {
    it(`refused '${reason}' with ${JSON.stringify(target)} ${dropped ? 'drops' : 'keeps'} the entry`, async () => {
      const m = freshModule();
      m.defer({ tabId: 't1', prompt: 'a', hold: HOLD, ...target });
      const { send } = recorder({ disposition: 'refused', reason });
      assert.deepEqual(await m.drain({ send }), [{ tabId: 't1', delivered: 0, dropped }]);
      assert.equal(m.summary().count, 1 - dropped);
    });
  }

  it('a kept refusal is stamped and not retried within the grace', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    const { calls, send } = recorder({ disposition: 'refused', reason: 'terminal-attached' });
    await m.drain({ send });
    assert.deepEqual(stored()[0].lastAttempt, { at: T0.toISOString() });
    vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS - 1);
    assert.deepEqual(await m.drain({ send }), []);
    assert.equal(calls.length, 1);
    vi.advanceTimersByTime(1);
    await m.drain({ send });
    assert.equal(calls.length, 2);
  });

  it('an unconfirmed send with no requestId gets no back-off', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    const { calls, send } = recorder({ disposition: 'unconfirmed', reason: 'no-window' });
    await m.drain({ send });
    await m.drain({ send });
    assert.equal(calls.length, 2);
  });
});

describe('a bad store file', () => {
  const corrupt = () => `${storeFile()}.corrupt`;
  const hold = (m, prompt) => m.defer({ tabId: 't1', prompt, hold: HOLD });
  let logged;
  beforeEach(() => { logged = vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('corrupt or wrong-shape is copied and logged once, replacing an older copy, before it is overwritten', () => {
    const m = freshModule();
    ['{not json', '[]', '{"version":1}', '{"entries":{}}', ''].forEach((bad, i) => {
      fs.writeFileSync(storeFile(), bad);
      assert.equal(m.summary().count, 0);
      assert.equal(m.summary().count, 0);
      assert.equal(logged.mock.calls.length, i + 1, JSON.stringify(bad));
      assert.match(logged.mock.calls[i][0], /^\[heldSchedulerTurns\] /);
      hold(m, 'a');
      assert.equal(logged.mock.calls.length, i + 1);
      assert.equal(fs.readFileSync(corrupt(), 'utf8'), bad);
      assert.equal(m.summary().count, 1);
    });
  });

  it('that cannot be read either is moved aside by the next write', () => {
    const m = freshModule();
    hold(m, 'old');
    const before = fs.readFileSync(storeFile(), 'utf8');
    const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(denied);
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation(denied);
    hold(m, 'new');
    read.mockRestore();
    copy.mockRestore();
    assert.equal(logged.mock.calls.length, 1);
    assert.equal(fs.readFileSync(corrupt(), 'utf8'), before);
    assert.equal(m.summary().count, 1);
  });

  it('is remembered per store: a bad chat-reports file does not make this one log again', () => {
    const m = freshModule();
    const reports = require('../../epic/chatReportStore.cjs');
    fs.writeFileSync(storeFile(), '{bad');
    fs.writeFileSync(require(PATHS).chatReportsPath(), '{bad');
    for (let i = 0; i < 2; i += 1) {
      m.summary();
      reports.findByHandler('h1');
    }
    assert.deepEqual(logged.mock.calls.map(([line]) => line.split(' ')[0]), ['[heldSchedulerTurns]', '[chatReportStore]']);
  });

  it('a missing file logs nothing', () => {
    const m = freshModule();
    assert.equal(m.summary().count, 0);
    hold(m, 'a');
    assert.equal(logged.mock.calls.length, 0);
    assert.equal(fs.existsSync(corrupt()), false);
  });
});
