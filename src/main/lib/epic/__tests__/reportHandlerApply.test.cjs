'use strict';
// Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/reportHandlerApply.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../chatReportStore.cjs');
const held = require('../../scheduler/heldSchedulerTurns.cjs');
const { applyReportResult } = require('../reportHandlerApply.cjs');
const { createPrdBatch } = require('../../prd/prdCreate.cjs');
const { setMissionLoopReadyForTest, MISSION_LOOP_NOT_READY_ERROR } = require('../../scheduler/missionLoopSwitch.cjs');
const config = require('../../../config.cjs');
const { markProjectDir } = require('../../../../../tests/helpers/projectMarker.cjs');

const HANDLER = '7-report-settled-20261224000000000';
const REPORT = 'Plan settled.\n1 refuted: 12-old';

let home;
let prevHome;
beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'report-apply-'));
  process.env.SM_SCHEDULER_HOME = home;
  store.open({ cwd: '/p', epicId: 'e1', sessionId: 's1', kind: 'settled', prompt: REPORT, handlerSlug: HANDLER });
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const job = (status = 'completed') => ({ slug: HANDLER, status });

function prd(slug, extra = {}) {
  return {
    title: `Title ${slug}`, slug, goal: 'behavior. Do it.', acceptanceCriteria: ['It works'],
    implementationNotes: 'Notes.', gate: ['npm test'], files: ['src/a.cjs'], ...extra,
  };
}

function result(extra = {}) {
  return { outcome: 'handled', reason: '', summary: 'Queued a repair.', prds: [], updates: [], release: null, ...extra };
}

const MISSION = {
  outcome: 'A page that reads at a glance',
  qualities: [{ id: 'layout', name: 'Layout', guide: '5: crowded. 8: calm.', pass: 8 }],
};

const RELEASE = { validateSlug: '20-validate-x', accepted: 1, rejected: [{ finding: 'f', reason: 'r' }] };

const FULL = () => result({
  prds: [prd('repair-a'), prd('repair-b')],
  updates: [{ prd: '12-x', files: ['src/b.cjs'] }, { prd: '13-y', bodyEdits: [{ old: 'one', new: '$& two' }] }],
  release: RELEASE,
});

/** Real store, recorded calls; `over` replaces single deps. */
function setup(over = {}) {
  const calls = [];
  const rec = (name, fn) => async (...args) => { calls.push([name, ...args]); return fn(...args); };
  const impl = {
    createPrds: (entries) => ({ ok: true, prds: entries.map((e, i) => ({ slug: e.slug, filename: `${30 + i}-${e.slug}.md` })) }),
    getPrd: () => ({ epicId: 'e1', body: 'only one here', status: 'pending' }),
    updatePrd: ({ slug }) => ({ ok: true, slug }),
    releasePlan: () => ({ ok: true }),
    sendPrompt: () => ({ disposition: 'sent' }),
    appendEvent: () => true,
    ...over,
  };
  const heldCall = (name) => (...a) => { calls.push([name, ...a]); return held[name](...a); };
  const deps = {
    held: { entriesFor: held.entriesFor, begin: heldCall('begin'), finish: heldCall('finish'), cancel: heldCall('cancel') },
    store: {
      ...store,
      markNoted: (...a) => { calls.push(['markNoted', ...a]); return store.markNoted(...a); },
      markSent: (...a) => { calls.push(['markSent', ...a]); return store.markSent(...a); },
    },
  };
  for (const [k, fn] of Object.entries(impl)) deps[k] = rec(k, fn);
  return {
    deps,
    calls,
    names: () => calls.map((c) => c[0]).filter((n) => n !== 'getPrd'),
    of: (name) => calls.filter((c) => c[0] === name).map((c) => c.slice(1)),
  };
}

const state = () => store.findByHandler(HANDLER).state;
const CHAT_STEPS = ['begin', 'markSent', 'sendPrompt', 'finish'];

describe('handled result', () => {
  it('runs every action in order, notes the summary and appends one event', async () => {
    const t = setup();
    const r = await applyReportResult({ job: job(), structured: FULL() }, t.deps);
    assert.equal(r.action, 'noted');
    assert.deepEqual(r.created, ['30-repair-a', '31-repair-b']);
    assert.deepEqual(t.names(), ['createPrds', 'updatePrd', 'updatePrd', 'releasePlan', 'markNoted', 'appendEvent']);
    assert.deepEqual(t.of('updatePrd'), [
      [{ slug: '12-x', cwd: '/p', files: ['src/b.cjs'] }],
      [{ slug: '13-y', cwd: '/p', body: 'only $& two here' }],
    ]);
    assert.deepEqual(t.of('releasePlan'), [[RELEASE]]);
    assert.deepEqual(t.of('markNoted'), [[HANDLER, 'Queued a repair.']]);
    const [[cwd, epicId, text, meta]] = t.of('appendEvent');
    assert.deepEqual([cwd, epicId, meta.prdSlug], ['/p', 'e1', HANDLER]);
    for (const s of ['Queued a repair.', '30-repair-a', '31-repair-b']) assert.ok(text.includes(s));
    assert.equal(state(), 'noted');
  });

  it('puts the PRDs in the report\'s own Epic and project', async () => {
    const t = setup();
    await applyReportResult({ job: job(), structured: result({ prds: [prd('repair-a'), prd('repair-b')] }) }, t.deps);
    const [[entries]] = t.of('createPrds');
    assert.deepEqual(entries.map((e) => [e.slug, e.sourcePromptId, e.cwd]), [['repair-a', 'e1', '/p'], ['repair-b', 'e1', '/p']]);
  });

  it('hands a mission brief to the batch create unchanged', async () => {
    const t = setup();
    const r = await applyReportResult({ job: job(), structured: result({ prds: [prd('better-page', { mission: MISSION }), prd('repair-b')] }) }, t.deps);
    assert.equal(r.action, 'noted');
    const [[entries]] = t.of('createPrds');
    assert.deepEqual(entries[0].mission, MISSION);
    assert.equal('mission' in entries[1], false);
  });

  it('skips empty prds, updates and release', async () => {
    const t = setup();
    await applyReportResult({ job: job(), structured: result() }, t.deps);
    assert.deepEqual(t.names(), ['markNoted', 'appendEvent']);
  });

  it('sends a dependsOn-only update as frontmatter.dependsOn', async () => {
    const t = setup();
    await applyReportResult({ job: job(), structured: result({ updates: [{ prd: '12-x', dependsOn: ['11-w'] }] }) }, t.deps);
    assert.deepEqual(t.of('updatePrd'), [[{ slug: '12-x', cwd: '/p', frontmatter: { dependsOn: ['11-w'] } }]]);
  });

  it('stays noted when the event cannot be appended', async () => {
    const t = setup({ appendEvent: () => { throw new Error('disk'); } });
    const r = await applyReportResult({ job: job(), structured: result() }, t.deps);
    assert.equal(r.action, 'noted');
    assert.equal(r.error, 'disk');
    assert.equal(t.of('sendPrompt').length, 0);
  });
});

describe('report goes to the chat', () => {
  const cases = [
    ['failed', job('failed'), FULL(), 'failed'],
    ['needs_review', job('needs_review'), FULL(), 'needs_review'],
    ['cancelled', job('cancelled'), FULL(), 'cancelled'],
    ['invalid result', job(), { outcome: 'handled' }, 'missing reason'],
    ['no result', job(), undefined, 'not an object'],
    ['needs-chat', job(), result({ outcome: 'needs-chat', reason: 'Ask\nthe owner' }), 'Ask the owner'],
  ];
  it.each(cases)('%s', async (_name, j, structured, why) => {
    const t = setup();
    const r = await applyReportResult({ job: j, structured }, t.deps);
    assert.equal(r.action, 'sent');
    assert.deepEqual(t.names(), CHAT_STEPS);
    const [[epicId, text, opts]] = t.of('sendPrompt');
    assert.equal(epicId, 'e1');
    assert.deepEqual(opts, { sessionId: 's1', cwd: '/p', origin: 'scheduler', heldKind: 'scheduler-notice' });
    const [lead, ...rest] = text.split('\n');
    assert.ok(lead.includes(why), lead);
    assert.equal(rest.join('\n'), `\n${REPORT}`);
    assert.equal(state(), 'sent');
  });

  it.each(['usage', 'unconfirmed-send'])('counts a send kept for later (%s) as sent', async (reason) => {
    const t = setup({ sendPrompt: () => ({ disposition: 'held', reason }) });
    const r = await applyReportResult({ job: job('failed') }, t.deps);
    assert.equal(r.action, 'sent');
    assert.equal(state(), 'sent');
  });

  it.each([
    ['refused', () => ({ disposition: 'refused', reason: 'busy' })],
    ['unconfirmed', () => ({ disposition: 'unconfirmed', reason: 'no-window' })],
    ['throws', () => { throw new Error('boom'); }],
  ])('a send that is not accepted is kept in the held store: %s', async (_name, sendPrompt) => {
    const t = setup({ sendPrompt });
    const r = await applyReportResult({ job: job('failed') }, t.deps);
    assert.deepEqual(r, { action: 'sent' });
    assert.equal(state(), 'sent');
    assert.equal(t.of('sendPrompt').length, 1);
    assert.deepEqual(held.entriesFor('e1').map((e) => e.prompt), [t.of('sendPrompt')[0][1]]);
  });

  it.each(['completed', 'unknown-target'])('refused for good as %s: settled, one event, nothing kept', async (reason) => {
    const t = setup({ sendPrompt: () => ({ disposition: 'refused', reason }) });
    const r = await applyReportResult({ job: job('failed') }, t.deps);
    assert.deepEqual(r, { action: 'unsent', error: `refused: ${reason}` });
    assert.equal(state(), 'sent');
    assert.deepEqual(held.entriesFor('e1'), []);
    const events = t.of('appendEvent');
    assert.equal(events.length, 1);
    assert.ok(events[0][2].includes(`could not reach this chat (${reason})`));
  });

  it('begin fails: nothing is sent and the entry stays open', async () => {
    const t = setup();
    t.deps.held.begin = () => { throw new Error('disk full'); };
    assert.deepEqual(await applyReportResult({ job: job('failed') }, t.deps), { action: 'unsent', error: 'disk full' });
    assert.deepEqual(t.names(), []);
    assert.equal(state(), 'applying');
  });

  it.each([
    ['throws', () => { throw new Error('disk full'); }],
    ['returns false', () => false],
  ])('markSent %s: the begun entry is cancelled and nothing is sent', async (_name, markSent) => {
    const t = setup();
    t.deps.store.markSent = markSent;
    const r = await applyReportResult({ job: job('failed') }, t.deps);
    assert.equal(r.action, 'unsent');
    assert.deepEqual(t.names(), ['begin', 'cancel']);
    assert.deepEqual(held.entriesFor('e1'), []);
    assert.equal(state(), 'applying');
  });
});

describe('refused actions', () => {
  /** Applies a result one action refuses; returns the text sent to the chat. */
  async function refused(over, structured, names) {
    const t = setup(over);
    const r = await applyReportResult({ job: job(), structured }, t.deps);
    assert.equal(r.action, 'sent');
    assert.deepEqual(t.names(), [...names, ...CHAT_STEPS]);
    const text = t.of('sendPrompt')[0][1];
    assert.ok(text.endsWith(REPORT));
    assert.equal(state(), 'sent');
    return text;
  }

  it('create refused: nothing else runs, batch errors are quoted', async () => {
    const text = await refused(
      { createPrds: () => ({ ok: false, errors: [{ index: 1, slug: 'repair-b', error: 'dup slug' }] }) },
      FULL(),
      ['createPrds'],
    );
    assert.match(text, /repair-b: dup slug/);
    assert.match(text, /Already applied: nothing/);
  });

  it('a build that cannot run a mission loop: the real batch create refuses, the chat gets the report', async () => {
    const cwd = path.join(fs.realpathSync(home), 'project');
    fs.mkdirSync(cwd);
    markProjectDir(cwd);
    config.addAllowedRoot(cwd);
    let numbers = 0;
    const remote = { allocateParallelGroup: async () => 900 + numbers++ };
    setMissionLoopReadyForTest(false);
    try {
      const text = await refused(
        { createPrds: (entries) => createPrdBatch(entries.map((e) => ({ ...e, cwd })), remote) },
        { ...FULL(), prds: [prd('repair-a'), prd('better-page', { mission: MISSION })] },
        ['createPrds'],
      );
      assert.ok(text.includes(`better-page: ${MISSION_LOOP_NOT_READY_ERROR}`), text);
      assert.match(text, /Already applied: nothing/);
    } finally {
      setMissionLoopReadyForTest(null);
    }
  });

  it('a malformed mission: nothing is applied and the lead names the field', async () => {
    const text = await refused({}, { ...FULL(), prds: [prd('better-page', { mission: { outcome: 'x' } })] }, []);
    assert.match(text.split('\n')[0], /not valid: prds\[0\]\.mission: qualities/);
  });

  it('update refused: the release does not run, applied work is listed', async () => {
    const text = await refused(
      { updatePrd: ({ slug }) => (slug === '13-y' ? { ok: false, error: 'job status is "running"' } : { ok: true }) },
      FULL(),
      ['createPrds', 'updatePrd', 'updatePrd'],
    );
    assert.match(text, /- queued PRD 30-repair-a/);
    assert.match(text, /- queued PRD 31-repair-b/);
    assert.match(text, /- updated PRD 12-x/);
    assert.match(text, /job status is "running"/);
    assert.doesNotMatch(text, /- updated PRD 13-y/);
  });

  it('release throws', async () => {
    const text = await refused(
      { releasePlan: () => { throw new Error('store locked'); } },
      FULL(),
      ['createPrds', 'updatePrd', 'updatePrd', 'releasePlan'],
    );
    assert.match(text, /- updated PRD 13-y/);
    assert.match(text, /store locked/);
  });

  it.each([
    ['absent', 'nothing like it', 'does not occur'],
    ['repeated', 'aa and aa', 'more than once'],
    ['overlapping itself', 'aaa', 'more than once'],
  ])('body edit whose old text is %s', async (_name, body, why) => {
    const text = await refused(
      { getPrd: () => ({ epicId: 'e1', body, status: 'pending' }) },
      result({ updates: [{ prd: '13-y', bodyEdits: [{ old: 'aa', new: 'x' }] }] }),
      [],
    );
    assert.ok(text.includes(why), text);
  });

  it.each([
    ['another Epic', () => ({ epicId: 'e2', body: 'one', status: 'pending' })],
    ['unknown PRD', () => null],
  ])('update and release of %s', async (_name, getPrd) => {
    const text = await refused({ getPrd }, result({ updates: [{ prd: '12-x', files: ['a'] }] }), []);
    assert.match(text, /12-x/);
    // Its turn is spawned: only then can the same text be sent again.
    for (const e of held.entriesFor('e1')) held.cancel(e.id);
    store.open({ cwd: '/p', epicId: 'e1', sessionId: 's1', kind: 'settled', prompt: REPORT, handlerSlug: 'h2' });
    const t = setup({ getPrd });
    await applyReportResult({ job: { slug: 'h2', status: 'completed' }, structured: result({ release: RELEASE }) }, t.deps);
    assert.deepEqual(t.names(), CHAT_STEPS);
  });
});

describe('once only', () => {
  it('ignores a job with no entry and a second call', async () => {
    const t = setup();
    assert.deepEqual(await applyReportResult({ job: { slug: 'nope', status: 'completed' }, structured: FULL() }, t.deps), { action: 'ignored' });
    await applyReportResult({ job: job(), structured: FULL() }, t.deps);
    const before = t.calls.length;
    assert.deepEqual(await applyReportResult({ job: job(), structured: FULL() }, t.deps), { action: 'ignored' });
    assert.equal(t.calls.length, before);
  });

  it('two concurrent applies create the PRDs once', async () => {
    const t = setup();
    const both = await Promise.all([1, 2].map(() => applyReportResult({ job: job(), structured: FULL() }, t.deps)));
    assert.deepEqual(both.map((r) => r.action).sort(), ['ignored', 'noted']);
    assert.equal(t.of('createPrds').length, 1);
    assert.equal(t.of('sendPrompt').length, 0);
  });

  it('claims before the first action', async () => {
    let seen;
    const t = setup({ createPrds: () => { seen = state(); return { ok: true, prds: [] }; } });
    await applyReportResult({ job: job(), structured: FULL() }, t.deps);
    assert.equal(seen, 'applying');
  });

  it('never throws', async () => {
    const bad = { store: { findByHandler() { throw new Error('io'); } } };
    assert.deepEqual(await applyReportResult({ job: job() }, bad), { action: 'error', error: 'io' });
    assert.equal((await applyReportResult()).action, 'error');
  });
});
