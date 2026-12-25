'use strict';
// Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/reportRouter.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { routeReport, chatTurnDigest } = require('../reportRouter.cjs');
const store = require('../chatReportStore.cjs');
const { transcriptPathFor } = require('../../../promptSessionTranscript.cjs');

const SENT = Object.freeze({ disposition: 'delivered', requestId: 'r1' });
const NOW = Date.parse('2026-12-24T01:02:03.004Z');

let home;
let cwd;
let prevHome;
beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'report-router-'));
  cwd = path.join(home, 'project');
  fs.mkdirSync(cwd);
  process.env.SM_SCHEDULER_HOME = path.join(home, 'scheduler');
  fs.mkdirSync(process.env.SM_SCHEDULER_HOME);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

/** A cold chat with a createPrd that answers in the real shape; override per test. */
function setup({ report = {}, deps = {} } = {}) {
  let nn = 6600;
  const send = vi.fn(async () => SENT);
  const createPrd = vi.fn(async (input) => {
    nn += 1;
    const filename = `${nn}-${input.slug}.md`;
    return { ok: true, applied: true, nn, filename, prdPath: `/prds/${filename}` };
  });
  const appendEvent = vi.fn(async () => true);
  const args = { cwd, epicId: 'e1', sessionId: 's1', kind: 'settled', prompt: 'PLAN SETTLED: 3 of 3 done.', send, ...report };
  const allDeps = {
    readCacheState: () => ({ cold: true, reason: 'cold' }),
    createPrd,
    appendEvent,
    contextDigest: async () => 'user: go',
    readEpicGoal: () => 'Make it fast.',
    gitHead: async () => 'abc1234',
    now: () => NOW,
    env: {},
    ...deps,
  };
  return { send: args.send, createPrd: allDeps.createPrd, appendEvent: allDeps.appendEvent, run: () => routeReport(args, allDeps) };
}

async function expectSentOnly(t) {
  assert.equal(await t.run(), SENT);
  assert.equal(t.send.mock.calls.length, 1);
  assert.equal(store.findOpenForSession('s1'), null);
  assert.equal(t.appendEvent.mock.calls.length, 0);
}

describe('routeReport sends to the chat', () => {
  const noCreate = {
    warm: { readCacheState: () => ({ cold: false, reason: 'cache still warm' }) },
    'cache state throws': { readCacheState: () => { throw new Error('x'); } },
    busy: { isBusy: (id) => id === 'e1' },
    paused: { isQueuePaused: async () => true },
    'pause check rejects': { isQueuePaused: async () => { throw new Error('x'); } },
    'kill switch': { env: { SM_FRESH_REPORTS: '0' } },
  };
  for (const [name, deps] of Object.entries(noCreate)) {
    it(`${name}: no PRD`, async () => {
      const t = setup({ deps });
      await expectSentOnly(t);
      assert.equal(t.createPrd.mock.calls.length, 0);
    });
  }

  it('reads the kill switch from process.env by default', async () => {
    vi.stubEnv('SM_FRESH_REPORTS', '0');
    try {
      const t = setup({ deps: { env: undefined } });
      await expectSentOnly(t);
      assert.equal(t.createPrd.mock.calls.length, 0);
    } finally { vi.unstubAllEnvs(); }
  });

  it('passes the session to the cache check', async () => {
    const readCacheState = vi.fn(() => ({ cold: false }));
    await setup({ deps: { readCacheState } }).run();
    assert.deepEqual(readCacheState.mock.calls, [[{ cwd, claudeSessionId: 's1', now: NOW }]]);
  });

  it('createPrd missing, or a report the store could not keep: no PRD', async () => {
    await expectSentOnly(setup({ deps: { createPrd: undefined } }));
    const t = setup({ report: { prompt: '' } });
    await expectSentOnly(t);
    assert.equal(t.createPrd.mock.calls.length, 0);
  });

  const createFails = {
    'create refused': async () => ({ ok: false, error: 'refused' }),
    'create throws': async () => { throw new Error('boom'); },
    'ok without a filename': async () => ({ ok: true, applied: true, nn: 7 }),
  };
  for (const [name, createPrd] of Object.entries(createFails)) {
    it(`${name}: asked once, then sent`, async () => {
      const t = setup({ deps: { createPrd: vi.fn(createPrd) } });
      await expectSentOnly(t);
      assert.equal(t.createPrd.mock.calls.length, 1);
    });
  }

  it('store open throws after the PRD exists: no handling entry is left', async () => {
    const t = setup({ deps: { store: { ...store, open: () => { throw new Error('disk full'); } } } });
    await expectSentOnly(t);
    assert.equal(t.createPrd.mock.calls.length, 1);
  });

  it('send rejects or throws: unconfirmed, not sent again', async () => {
    const sends = [
      vi.fn(async () => { throw new Error('no window'); }),
      vi.fn(() => { throw new Error('no window'); }),
    ];
    for (const send of sends) {
      for (const deps of [{ readCacheState: () => ({ cold: false }) }, { createPrd: async () => ({ ok: false }) }]) {
        send.mockClear();
        assert.deepEqual(await setup({ report: { send }, deps }).run(), { disposition: 'unconfirmed', reason: 'no window' });
        assert.equal(send.mock.calls.length, 1);
      }
    }
  });

  it('never throws on missing arguments', async () => {
    assert.equal((await routeReport()).disposition, 'unconfirmed');
  });
});

describe('routeReport hands a cold chat\'s report off', () => {
  it('creates one job, keeps the report and says so in the Epic', async () => {
    const t = setup();
    const res = await t.run();
    const { filename } = await t.createPrd.mock.results[0].value;
    const slug = filename.slice(0, -'.md'.length);

    assert.deepEqual(res, { disposition: 'handed-off', slug });
    assert.equal(t.send.mock.calls.length, 0);
    assert.equal(t.createPrd.mock.calls.length, 1);
    const input = t.createPrd.mock.calls[0][0];
    assert.equal(input.agentType, 'report-handler');
    assert.equal(input.disposition, 'new-head');
    for (const part of ['PLAN SETTLED: 3 of 3 done.', 'user: go', 'Make it fast.', 'Base: abc1234']) {
      assert.ok(input.implementationNotes.includes(part), part);
    }
    const entry = store.findOpenForSession('s1');
    assert.equal(entry.handlerSlug, slug);
    assert.equal(entry.state, 'handling');
    assert.equal(entry.prompt, 'PLAN SETTLED: 3 of 3 done.');
    assert.deepEqual(t.appendEvent.mock.calls, [[
      cwd, 'e1', `Report received while this chat was idle; a fresh session is handling it (${slug}).`, { prdSlug: slug },
    ]]);
  });

  it('an event failure does not change the route', async () => {
    const t = setup({ deps: { appendEvent: async () => { throw new Error('locked'); } } });
    assert.equal((await t.run()).disposition, 'handed-off');
    assert.equal(t.send.mock.calls.length, 0);
    assert.equal(console.error.mock.calls.length, 1);
  });

  it('a second report for the same chat waits for the first, also when both arrive at once', async () => {
    const t = setup();
    const [first, second] = await Promise.all([t.run(), t.run()]);
    const third = await t.run();
    const inputs = t.createPrd.mock.calls.map(([input]) => input);
    assert.deepEqual(inputs.map((i) => i.dependsOn), [undefined, [first.slug], [second.slug]]);
    assert.ok(inputs[1].implementationNotes.includes(first.slug));
    assert.equal(store.findOpenForSession('s1').handlerSlug, third.slug);
  });

  it('works from the project files with the default readers', async () => {
    const t = setup({ deps: { contextDigest: undefined, readEpicGoal: undefined, gitHead: undefined, appendEvent: undefined } });
    const index = path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'active-index.json');
    fs.mkdirSync(path.dirname(index), { recursive: true });
    fs.writeFileSync(index, JSON.stringify({
      sessions: { e1: { id: 'e1', status: 'active', goalText: 'Goal from the index' } },
      events: { e1: [{ id: 'ev0', promptSessionId: 'e1', kind: 'prompt', causedByEventId: null, text: 'x' }] },
    }));
    writeTranscript([{ eventId: 'c1', role: 'user', text: 'newest chat turn' }]);
    const { slug } = await t.run();
    const notes = t.createPrd.mock.calls[0][0].implementationNotes;
    for (const part of ['Goal from the index', '> user: newest chat turn', 'Base: unknown']) assert.ok(notes.includes(part), part);
    const { events } = JSON.parse(fs.readFileSync(index, 'utf8'));
    assert.equal(events.e1.length, 2);
    assert.equal(events.e1[1].kind, 'response');
    assert.equal(events.e1[1].prdSlug, slug);
  });
});

function writeTranscript(rows) {
  const file = transcriptPathFor(cwd, 'e1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => `${JSON.stringify({ v: 1, epicId: 'e1', at: '2026-12-24T00:00:00Z', ...r })}\n`).join(''));
}

describe('chat-turn digest', () => {
  const jobRows = Array.from({ length: 4 }, (_, i) => [
    { eventId: `prd:${i}-job`, role: 'user', text: 'P'.repeat(30000) },
    { eventId: `prd-result:${i}-job:run`, role: 'assistant', text: 'R'.repeat(30000) },
  ]).flat();

  it('the job input keeps the newest chat turns when big job turns follow them', async () => {
    writeTranscript([
      { eventId: 'c1', role: 'user', text: 'please fix the header' },
      { eventId: null, role: 'assistant', text: 'queued two PRDs' },
      ...jobRows,
    ]);
    const t = setup({ deps: { contextDigest: undefined } });
    await t.run();
    const notes = t.createPrd.mock.calls[0][0].implementationNotes;
    assert.ok(notes.includes('> user: please fix the header\n> \n> assistant: queued two PRDs'));
    assert.ok(!/P{50}|R{50}/.test(notes));
  });

  it('keeps the end of a long turn and the newest turns up to 8000 characters, oldest first', async () => {
    writeTranscript(Array.from({ length: 6 }, (_, i) => ({ eventId: `c${i}`, role: 'user', text: `START${i}${'x'.repeat(2500)}END${i}` })));
    const digest = await chatTurnDigest(cwd, 'e1');
    assert.ok(digest.length <= 8000);
    assert.deepEqual(digest.match(/END\d/g), ['END3', 'END4', 'END5']);
    assert.ok(!digest.includes('START'));
  });
});
