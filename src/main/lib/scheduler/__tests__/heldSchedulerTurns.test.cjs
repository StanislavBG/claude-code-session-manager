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

  it('sends what the chat accepts in one prompt, oldest first, and the rest in the next drains', async () => {
    const { chatRun } = require('../../../ipcSchemas.cjs').schemas;
    const m = freshModule();
    const texts = ['a', 'b', 'c'].map((c) => c + 'é'.repeat(20 * 1024));
    const huge = 'd'.repeat(101 * 1024);
    for (const prompt of [...texts, huge, 'last']) m.defer({ tabId: 't', prompt, kind: 'job-notice', hold: HOLD });
    const sent = [];
    const send = async (tabId, prompt) => { sent.push(prompt); return { disposition: 'handed-off' }; };
    const counts = [];
    for (let i = 0; i < 5; i += 1) counts.push((await m.drain({ send })).map((r) => r.delivered));
    assert.deepEqual(counts, [[2], [1], [1], [1], []]);
    assert.ok(sent[0].includes(texts[0]) && sent[0].includes(texts[1]) && !sent[0].includes(texts[2]));
    assert.ok(sent[1].includes(texts[2]) && sent[2].includes(huge) && sent[3].includes('last'));
    const ok = (prompt) => chatRun.safeParse({ tabId: 't', sessionId: 's', cwd: '/p', resume: true, prompt }).success;
    assert.deepEqual(sent.map(ok), [true, true, false, true]);
  });

  it('sends a lone message that only fits without the header as it is', async () => {
    const { CHAT_PROMPT_MAX_BYTES } = require('../../../ipcSchemas.cjs');
    const m = freshModule();
    const nearLimit = 'x'.repeat(CHAT_PROMPT_MAX_BYTES - 50);
    for (const prompt of [nearLimit, 'next']) m.defer({ tabId: 't', prompt, kind: 'job-notice', hold: HOLD });
    const sent = [];
    const send = async (tabId, prompt) => { sent.push(prompt); return { disposition: 'handed-off' }; };
    await m.drain({ send });
    assert.deepEqual(sent, [nearLimit]);
    await m.drain({ send });
    assert.ok(sent[1].includes('usage hold') && sent[1].includes('next'));
    assert.deepEqual(m.entriesFor('t'), []);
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
    assert.equal(m.confirmLateDelivery('rq-unknown', 'handed-off'), 0);
    assert.equal(m.confirmLateDelivery('rq-1', 'handed-off'), 1);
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
    assert.equal(m.confirmLateDelivery('rq-1', 'handed-off'), 1);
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

describe('store before send', () => {
  const T0 = new Date('2026-12-24T10:00:00Z');
  const stored = () => JSON.parse(fs.readFileSync(storeFile(), 'utf8')).entries;
  const put = (...entries) => fs.writeFileSync(storeFile(), JSON.stringify({ version: 1, entries }));
  const entry = (over) => ({ id: 'e1', tabId: 't1', kind: 'job-notice', prompt: 'a', sessionId: null, cwd: null, heldAt: '2026-12-24T09:00:00Z', ...over });
  const MSG = { tabId: 't1', prompt: 'a', kind: 'job-notice', sessionId: 's1', cwd: '/p', reportKind: 'settled' };
  const AT0 = { at: T0.toISOString() };
  const HELD = { disposition: 'held', reason: 'usage' };
  const REFUSED = { disposition: 'refused', reason: 'terminal-attached' };
  const NO_WINDOW = { disposition: 'unconfirmed', reason: 'no-window' };
  const TIMEOUT = { disposition: 'unconfirmed', reason: 'timeout', requestId: 'rq-1' };
  const WARNING = /may be repeats/;
  const pastGrace = (m) => vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS);
  const failWrites = () => vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
  let logged;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** Drain, answering each tab with answer(tabId) ('handed-off' by default); returns what was sent. */
  async function drain(m, answer = () => ({ disposition: 'handed-off' })) {
    const calls = [];
    const results = await m.drain({ send: async (tabId, prompt) => { calls.push({ tabId, prompt }); return answer(tabId); } });
    return { calls, results };
  }

  it('begin stores the marked entry; the same message again updates it', () => {
    const m = freshModule();
    const a = m.begin(MSG);
    assert.equal(a.created, true);
    const [e] = stored();
    assert.deepEqual(e, {
      id: a.id, tabId: 't1', kind: 'job-notice', prompt: 'a', sessionId: 's1', cwd: '/p', heldAt: AT0.at,
      holdReason: null, holdDetail: null, reportKind: 'settled',
      reason: 'unconfirmed-send', sending: true, mayHaveRun: true, lastAttempt: AT0,
      sends: [{ id: e.sends[0].id, hash: e.sends[0].hash, ranBefore: false }],
    });
    vi.advanceTimersByTime(5000);
    assert.deepEqual(m.begin(MSG), { id: a.id, created: false });
    assert.equal(stored().length, 1);
    assert.equal(stored()[0].lastAttempt.at, new Date().toISOString());
  });

  it('begin marks an entry defer stored, with the same kind mapping', () => {
    const m = freshModule();
    const held = m.defer({ tabId: 't1', prompt: 'a', kind: 'odd', hold: HOLD });
    assert.deepEqual(m.begin({ tabId: 't1', prompt: 'a' }), { id: held.id, created: false });
    assert.equal(stored()[0].mayHaveRun, true);
    assert.equal(stored()[0].reason, 'unconfirmed-send');
  });

  it('begin rejects a bad message and throws when it cannot store', () => {
    const m = freshModule();
    assert.throws(() => m.begin({ prompt: 'a' }), /begin: tabId/);
    assert.throws(() => m.begin({ tabId: 't1' }), /begin: prompt/);
    failWrites();
    assert.throws(() => m.begin(MSG), /disk full/);
  });

  for (const [result] of [
    [{ disposition: 'handed-off' }],
    [{ disposition: 'refused', reason: 'completed' }],
    [{ disposition: 'refused', reason: 'unknown-target' }],
  ]) {
    it(`finish ${JSON.stringify(result)} removes the entry, and is harmless a second time`, () => {
      const m = freshModule();
      const { id } = m.begin(MSG);
      m.finish(id, result);
      assert.deepEqual(stored(), []);
      m.finish(id, result);
      assert.deepEqual(stored(), []);
    });
  }

  it('finish keeps an unknown-target refusal when the send named no cwd', () => {
    const m = freshModule();
    m.finish(m.begin({ ...MSG, cwd: undefined }).id, { disposition: 'refused', reason: 'unknown-target' });
    assert.equal(stored().length, 1);
  });

  it('finish held by the usage hold makes an ordinary hold entry, also after defer', async () => {
    const m = freshModule();
    m.setHoldProvider(() => HOLD);
    const { id } = m.begin(MSG);
    assert.equal(m.defer({ ...MSG, hold: HOLD }).id, id);
    m.finish(id, HELD);
    const [e] = stored();
    assert.equal(stored().length, 1);
    for (const key of ['reason', 'sending', 'lastAttempt']) assert.equal(key in e, false, key);
    assert.deepEqual([e.mayHaveRun, e.holdReason, e.holdDetail, e.reportKind], [false, 'usage', HOLD.detail, 'settled']);
    const { calls } = await drain(m);
    assert.ok(calls[0].prompt.startsWith('The usage hold kept 1 scheduler message(s)'));
  });

  it('finish unconfirmed with a requestId stamps it; the late answer removes the entry', () => {
    const m = freshModule();
    const { id } = m.begin(MSG);
    m.finish(id, TIMEOUT);
    const [e] = stored();
    assert.deepEqual(e.lastAttempt, { requestId: 'rq-1', at: AT0.at });
    assert.equal(e.mayHaveRun, true);
    assert.equal('sending' in e, false);
    assert.equal(m.confirmLateDelivery('rq-1', 'handed-off'), 1);
    assert.deepEqual(stored(), []);
  });

  it('finish no-window: the next drain sends at once, without a repeat warning', async () => {
    const m = freshModule();
    m.finish(m.begin(MSG).id, NO_WINDOW);
    assert.equal(stored()[0].mayHaveRun, false);
    const { calls } = await drain(m);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.startsWith('1 scheduler message(s) for this session could not be delivered earlier. They'));
    assert.doesNotMatch(calls[0].prompt, /usage hold|repeat/);
  });

  it('finish refused: the first retry waits the grace and has no repeat warning', async () => {
    const m = freshModule();
    m.finish(m.begin(MSG).id, REFUSED);
    assert.deepEqual([stored()[0].lastAttempt, stored()[0].mayHaveRun, 'sending' in stored()[0]], [AT0, false, false]);
    vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS - 1);
    assert.equal((await drain(m)).calls.length, 0);
    vi.advanceTimersByTime(1);
    const { calls } = await drain(m);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0].prompt, /repeat/);
  });

  for (const result of [undefined, null, {}, { disposition: 'unconfirmed', reason: 'boom' }, { disposition: 'held', reason: 'unconfirmed-send' }]) {
    it(`finish ${JSON.stringify(result)} keeps the entry as begin stored it`, () => {
      const m = freshModule();
      const { id } = m.begin(MSG);
      const { sending, ...before } = stored()[0];
      assert.equal(sending, true);
      m.finish(id, result);
      assert.deepEqual(stored(), [before]);
    });
  }

  it('cancel removes only the entry that was not sent', () => {
    const m = freshModule();
    const { id } = m.begin(MSG);
    m.defer({ tabId: 't1', prompt: 'b', hold: HOLD });
    assert.equal(m.cancel(id), true);
    assert.equal(m.cancel(id), false);
    assert.deepEqual(stored().map((e) => e.prompt), ['b']);
  });

  it('a stop between begin and finish: delivered after the grace, with the warning', async () => {
    freshModule().begin(MSG);
    const m = freshModule();
    vi.advanceTimersByTime(m.LAST_ATTEMPT_GRACE_MS - 1);
    assert.equal(m.summary().count, 0);
    assert.equal((await drain(m)).calls.length, 0);
    vi.advanceTimersByTime(1);
    assert.deepEqual(m.summary(), { count: 1, tabs: ['t1'] });
    const { calls, results } = await drain(m);
    assert.match(calls[0].prompt, WARNING);
    assert.deepEqual(results, [{ tabId: 't1', delivered: 1, dropped: 0 }]);
    assert.deepEqual(stored(), []);
  });

  it('a stop between two tabs: the first is done, the second in flight is resent with the warning', async () => {
    const m1 = freshModule();
    m1.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    m1.defer({ tabId: 't2', prompt: 'b', hold: HOLD });
    m1.defer({ tabId: 't3', prompt: 'c', hold: HOLD });
    let seen;
    const reached = new Promise((resolve) => {
      m1.drain({ send: (tabId) => {
        if (tabId === 't1') return Promise.resolve({ disposition: 'handed-off' });
        seen = stored();
        resolve();
        return new Promise(() => {});
      } });
    });
    await reached;
    assert.deepEqual(seen.map((e) => [e.tabId, e.mayHaveRun, e.lastAttempt]), [['t2', true, AT0], ['t3', undefined, undefined]]);
    const m2 = freshModule();
    const now = await drain(m2);
    assert.deepEqual(now.calls.map((c) => c.tabId), ['t3']);
    assert.doesNotMatch(now.calls[0].prompt, WARNING);
    pastGrace(m2);
    const later = await drain(m2);
    assert.deepEqual(later.calls.map((c) => c.tabId), ['t2']);
    assert.match(later.calls[0].prompt, WARNING);
  });

  it('a tab that cannot be marked gets nothing; the next tab is sent', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    m.defer({ tabId: 't2', prompt: 'b', hold: HOLD });
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    const { calls, results } = await drain(m);
    assert.deepEqual(calls.map((c) => c.tabId), ['t2']);
    assert.deepEqual(results[0], { tabId: 't1', delivered: 0, dropped: 0 });
    assert.equal(logged.mock.calls.length, 1);
    assert.deepEqual(stored().map((e) => [e.tabId, e.mayHaveRun]), [['t1', undefined]]);
  });

  it('an entry removed or begun while an earlier tab was sending is not sent', async () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    const gone = m.defer({ tabId: 't2', prompt: 'b', hold: HOLD });
    m.defer({ tabId: 't3', prompt: 'c', hold: HOLD });
    const { calls } = await drain(m, () => {
      m.cancel(gone.id);
      m.begin({ tabId: 't3', prompt: 'c' });
      return { disposition: 'handed-off' };
    });
    assert.deepEqual(calls.map((c) => c.tabId), ['t1']);
    assert.deepEqual(stored().map((e) => [e.tabId, e.sending]), [['t3', true]]);
  });

  it('a failed write after a send is logged; the entry stays marked and is resent with the warning', async () => {
    const m = freshModule();
    const { id } = m.begin(MSG);
    m.defer({ tabId: 't2', prompt: 'b', hold: HOLD });
    m.defer({ tabId: 't3', prompt: 'c', hold: HOLD });
    let spy = failWrites();
    m.finish(id, { disposition: 'handed-off' });
    assert.equal(logged.mock.calls.length, 1);
    spy.mockRestore();
    const { calls } = await drain(m, (tabId) => {
      if (tabId === 't2') spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk full'); });
      return { disposition: 'handed-off' };
    });
    spy.mockRestore();
    assert.deepEqual(calls.map((c) => c.tabId), ['t2', 't3']);
    assert.equal(logged.mock.calls.length, 2);
    assert.deepEqual(stored().map((e) => [e.tabId, e.mayHaveRun]), [['t1', true], ['t2', true]]);
    pastGrace(m);
    const again = await drain(m);
    assert.equal(again.calls.length, 2);
    for (const c of again.calls) assert.match(c.prompt, WARNING);
  });

  it('the header and the marks name exactly the messages that may be repeats', () => {
    const { buildCoalescedPrompt: build } = freshModule();
    const UN = { reason: 'unconfirmed-send' };
    const hold = entry({ mayHaveRun: false });
    const text = build([hold, entry({ prompt: 'b', heldAt: '2026-12-24T09:01:00Z', mayHaveRun: true }), entry({ prompt: 'c', heldAt: '2026-12-24T09:02:00Z', ...UN })]);
    assert.match(text, /2 of them could not be confirmed as delivered earlier and may be repeats/);
    assert.deepEqual(text.match(/\[Message .*\]/g), ['[Message 2 of 3 may be a repeat]', '[Message 3 of 3 may be a repeat]']);
    assert.ok(!text.includes('usage hold'));
    assert.equal(build([hold]), 'The usage hold kept 1 scheduler message(s) for this session while automatic work was paused. They are delivered now, oldest first.\n\n--- 1 of 1 ---\na');
    assert.equal(build([hold, entry({ mayHaveRun: false, ...UN })]).split('\n')[0],
      '2 scheduler message(s) for this session could not be delivered earlier. They are delivered now, oldest first.');
  });

  const EARLIER = { requestId: 'rq-0', at: '2026-12-24T09:00:00.000Z' };
  for (const via of ['finish', 'drain']) {
    const attempt = async (m, result) => {
      if (via === 'drain') await drain(m, () => result);
      else m.finish(m.begin({ tabId: 't1', prompt: 'a', kind: 'job-notice' }).id, result);
      return stored()[0];
    };
    for (const [name, before, had] of [
      ['no mark', {}, false],
      ['mayHaveRun false', { mayHaveRun: false, reason: 'unconfirmed-send' }, false],
      ['mayHaveRun true', { mayHaveRun: true }, true],
      ['only the old reason', { reason: 'unconfirmed-send' }, true],
    ]) {
      it(`${via}: an attempt that did not run restores an entry with ${name}`, async () => {
        for (const result of [REFUSED, HELD, NO_WINDOW]) {
          const m = freshModule();
          put(entry({ ...before, lastAttempt: EARLIER, sending: true, reportKind: 'reviewed' }));
          const e = await attempt(m, result);
          assert.equal(e.mayHaveRun, had, result.disposition);
          assert.deepEqual(e.lastAttempt, result === REFUSED ? AT0 : EARLIER);
          assert.equal('sending' in e, false);
          assert.equal(e.reportKind, 'reviewed');
        }
      });
    }

    it(`${via}: a late answer to the earlier request still counts while a resend is in flight`, async () => {
      const m = freshModule();
      put(entry({ mayHaveRun: true, lastAttempt: EARLIER }));
      if (via === 'drain') {
        await drain(m, () => { assert.equal(m.confirmLateDelivery('rq-0', 'handed-off'), 1); return TIMEOUT; });
      } else {
        const { id } = m.begin({ tabId: 't1', prompt: 'a', kind: 'job-notice' });
        assert.equal(m.confirmLateDelivery('rq-0', 'handed-off'), 1);
        m.finish(id, TIMEOUT);
      }
      assert.deepEqual(stored(), []);
    });
  }

  it('summary leaves out only a first send in flight', () => {
    const m = freshModule();
    m.begin(MSG);
    const refused = m.begin({ tabId: 't2', prompt: 'b' });
    m.finish(refused.id, REFUSED);
    assert.deepEqual(m.summary(), { count: 1, tabs: ['t2'] });
    pastGrace(m);
    assert.equal(m.summary().count, 2);
  });

  it('defer after a refusal: an unanswered send marks the entry as maybe run', () => {
    const m = freshModule();
    m.finish(m.begin(MSG).id, REFUSED);
    m.defer({ ...MSG, reason: 'unconfirmed-send', attempt: { requestId: 'rq-9' } });
    assert.deepEqual([stored()[0].mayHaveRun, stored()[0].reportKind], [true, 'settled']);
  });

  describe.each(['queued', 'sent'])("a message answered '%s'", (disposition) => {
    const QUEUED = { disposition };
    const queue = (m, over) => { const { id } = m.begin({ ...MSG, ...over }); m.finish(id, QUEUED); return id; };

    it('stays stored, is not counted, due or sent, and goes when its turn starts, however late', async () => {
      const m = freshModule();
      const id = queue(m, { prompt: ' a\n' });
      m.defer({ tabId: 't1', prompt: 'other', hold: HOLD });
      vi.advanceTimersByTime(48 * 60 * 60 * 1000);
      assert.deepEqual(m.summary(), { count: 1, tabs: ['t1'] });
      assert.deepEqual(m.due().get('t1').map((e) => e.prompt), ['other']);
      assert.equal(m.take(id), false);
      assert.doesNotMatch((await drain(m)).calls[0].prompt, /\n a\n/);
      assert.equal(m.removeSent('t2', 'a'), 0);
      assert.equal(m.removeSent('t1', 'something else'), 0);
      assert.equal(stored().length, 1);
      assert.equal(m.removeSent('t1', 'a'), 1);
      assert.deepEqual(stored(), []);
      m.finish(id, QUEUED);
      assert.deepEqual(stored(), []);
    });

    for (const [name, lose] of [['an app stop', () => freshModule()], ['a window reload', (m) => { m.renewQueueLifetime(); return m; }]]) {
      it(`after ${name} it is sent at the next drain, without the warning`, async () => {
        const m = lose((() => { const first = freshModule(); queue(first); return first; })());
        assert.equal(m.summary().count, 1);
        const { calls, results } = await drain(m);
        assert.equal(calls.length, 1);
        assert.doesNotMatch(calls[0].prompt, /repeat/);
        assert.deepEqual(results, [{ tabId: 't1', delivered: 1, dropped: 0 }]);
      });

      it(`after ${name} it has the warning when an earlier attempt may have run`, async () => {
        const first = freshModule();
        put(entry({ mayHaveRun: true, lastAttempt: AT0 }));
        queue(first, { kind: 'job-notice' });
        const { calls } = await drain(lose(first));
        assert.match(calls[0].prompt, WARNING);
      });
    }

    it('a coalesced batch waits as one and goes with one turn; a later message stays', async () => {
      const m = freshModule();
      m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
      m.defer({ tabId: 't1', prompt: 'b', hold: HOLD });
      const { calls, results } = await drain(m, () => QUEUED);
      assert.deepEqual(results, [{ tabId: 't1', delivered: 2, dropped: 0 }]);
      m.defer({ tabId: 't1', prompt: 'c', hold: HOLD });
      assert.equal(m.removeSent('t1', 'a'), 0);
      assert.equal(m.removeSent('t1', calls[0].prompt), 2);
      assert.deepEqual(stored().map((e) => e.prompt), ['c']);
    });

    it('two sends of one text: each turn removes one of them', () => {
      const m = freshModule();
      queue(m);
      queue(m, { kind: 'settle-digest' });
      assert.equal(m.removeSent('t1', 'a'), 1);
      assert.equal(m.removeSent('t1', 'a'), 1);
    });

    it('a turn that starts before finish, or after a timeout and a resend, removes the entry', async () => {
      const m = freshModule();
      const { id } = m.begin(MSG);
      assert.equal(m.removeSent('t1', 'a'), 1);
      m.finish(id, QUEUED);
      assert.deepEqual(stored(), []);

      m.finish(m.begin(MSG).id, TIMEOUT);
      pastGrace(m);
      await drain(m, () => TIMEOUT);
      assert.equal(m.removeSent('t1', 'a'), 1);
    });

    it('a refused send is not matched any more', () => {
      const m = freshModule();
      m.finish(m.begin(MSG).id, REFUSED);
      assert.equal(m.removeSent('t1', 'a'), 0);
    });

    it("a late answer leaves it waiting, with the marks from before that attempt", async () => {
      const m = freshModule();
      m.finish(m.begin(MSG).id, TIMEOUT);
      assert.equal(m.confirmLateDelivery('rq-1', disposition), 1);
      pastGrace(m);
      assert.equal(m.summary().count, 0);
      assert.equal((await drain(m)).calls.length, 0);
      m.renewQueueLifetime();
      const { calls } = await drain(m);
      assert.doesNotMatch(calls[0].prompt, /repeat/);
    });

    it("a late answer while a resend is in flight also leaves it waiting", async () => {
      const m = freshModule();
      m.finish(m.begin(MSG).id, TIMEOUT);
      pastGrace(m);
      await drain(m, () => { assert.equal(m.confirmLateDelivery('rq-1', disposition), 1); return REFUSED; });
      assert.equal(m.summary().count, 0);
      assert.equal(stored()[0].mayHaveRun, false);
      assert.equal(m.removeSent('t1', 'a'), 1);
    });

    it('acceptRun: a page reload does not make it due, a late answer does not undo that, an app stop does', async () => {
      const m = freshModule();
      const { id } = m.begin(MSG);
      const sendId = m.acceptRun('t1', 'a');
      m.finish(id, QUEUED);
      m.renewQueueLifetime();
      assert.equal(m.summary().count, 0);
      assert.equal(m.due().size, 0);
      assert.equal(m.take(id), false);
      const stopped = JSON.stringify({ version: 1, entries: stored() });
      assert.equal(m.removeRun(sendId), 1);
      assert.equal(m.removeRun(sendId), 0);
      m.finish(id, QUEUED);
      assert.deepEqual(stored(), []);

      fs.writeFileSync(storeFile(), stopped);
      const { calls } = await drain(freshModule());
      assert.equal(calls.length, 1);
      assert.doesNotMatch(calls[0].prompt, /repeat/);
    });

    it('acceptRun before any answer: after an app stop the warning is there only for an earlier attempt', async () => {
      for (const ran of [false, true]) {
        const m = freshModule();
        put(entry({ mayHaveRun: ran }));
        m.begin({ tabId: 't1', prompt: 'a', kind: 'job-notice' });
        assert.ok(m.acceptRun('t1', 'a'));
        const { calls } = await drain(freshModule());
        assert.equal(WARNING.test(calls[0].prompt), ran);
      }
    });

    it('acceptRun during a resend that is then refused leaves no warning', async () => {
      const m = freshModule();
      m.finish(m.begin(MSG).id, TIMEOUT);
      pastGrace(m);
      await drain(m, () => { assert.ok(m.acceptRun('t1', 'a')); return REFUSED; });
      assert.equal(m.summary().count, 0);
      assert.equal(stored()[0].mayHaveRun, false);
    });

    it('acceptRun of unknown text writes nothing; a failed write is logged and the run can still remove it', () => {
      const m = freshModule();
      assert.equal(m.acceptRun('t1', 'a'), null);
      queue(m);
      const spy = failWrites();
      assert.equal(m.acceptRun('t1', 'other'), null);
      assert.equal(logged.mock.calls.length, 0);
      const sendId = m.acceptRun('t1', 'a');
      assert.equal(logged.mock.calls.length, 1);
      spy.mockRestore();
      assert.equal(m.removeRun(sendId), 1);
    });

    it('of two sends of one text, a removed ticket is the one whose run was not accepted', () => {
      const m = freshModule();
      const first = queue(m);
      queue(m, { kind: 'settle-digest' });
      m.acceptRun('t1', 'a');
      assert.equal(m.removeSent('t1', 'a'), 1);
      assert.deepEqual(stored().map((e) => e.id), [first]);
    });

    it('a failed write in removeSent is logged and never thrown', () => {
      const m = freshModule();
      queue(m);
      failWrites();
      assert.equal(m.removeSent('t1', 'a'), 0);
      assert.equal(logged.mock.calls.length, 1);
    });
  });
});

describe('removeForSession', () => {
  const raw = () => fs.readFileSync(storeFile(), 'utf8');
  const entries = () => JSON.parse(raw()).entries;
  afterEach(() => { assert.equal(fs.existsSync(`${storeFile()}.corrupt`), false); });

  it('removes by tabId or sessionId and leaves other sessions unchanged', () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    m.defer({ tabId: 't9', prompt: 'b', sessionId: 's1', hold: HOLD });
    const kept = [
      m.defer({ tabId: 't2', prompt: 'a', sessionId: 's2', hold: HOLD }),
      m.defer({ tabId: 't3', prompt: 'no session id', hold: HOLD }),
    ];
    const file = storeFile();
    assert.deepEqual(m.removeForSession({ ids: ['t1', null, undefined] }), { removed: 1, file });
    assert.deepEqual(m.removeForSession({ ids: ['s1'] }), { removed: 1, file });
    assert.deepEqual(entries(), kept);
  });

  it('removes a message whose send is in flight; a later finish does not bring it back', () => {
    for (const result of [
      { disposition: 'queued' },
      { disposition: 'refused', reason: 'terminal-attached' },
      { disposition: 'held', reason: 'usage' },
      { disposition: 'unconfirmed', reason: 'timeout', requestId: 'rq-1' },
      undefined,
    ]) {
      const m = freshModule();
      const { id } = m.begin({ tabId: 't1', prompt: 'a' });
      assert.equal(m.removeForSession({ ids: ['t1'] }).removed, 1);
      m.finish(id, result);
      assert.deepEqual(entries(), []);
    }
  });

  it('a dry run keeps the marks of a send in flight', () => {
    const m = freshModule();
    const { id } = m.begin({ tabId: 't1', prompt: 'a' });
    const before = raw();
    assert.equal(m.removeForSession({ ids: ['t1'], dryRun: true }).removed, 1);
    assert.equal(raw(), before);
    m.finish(id, { disposition: 'refused', reason: 'terminal-attached' });
    assert.equal(entries()[0].mayHaveRun, false);
  });

  it('an empty ids list and no match write nothing', () => {
    const m = freshModule();
    m.defer({ tabId: 't1', prompt: 'a', hold: HOLD });
    fs.writeFileSync(storeFile(), JSON.stringify(JSON.parse(raw())));
    const before = raw();
    assert.equal(m.removeForSession({ ids: [] }).removed, 0);
    assert.equal(m.removeForSession({ ids: ['nope'] }).removed, 0);
    assert.equal(raw(), before);
  });

  it('a missing file removes nothing; a corrupt one throws, is named and stays as it was', () => {
    const m = freshModule();
    assert.deepEqual(m.removeForSession({ ids: ['t1'] }), { removed: 0, file: storeFile() });
    assert.equal(fs.existsSync(storeFile()), false);
    for (const bad of ['{not json', '{"version":1}']) {
      fs.writeFileSync(storeFile(), bad);
      assert.throws(() => m.removeForSession({ ids: ['t1'] }), (err) => err.message.includes(storeFile()));
      assert.equal(raw(), bad);
    }
  });
});
