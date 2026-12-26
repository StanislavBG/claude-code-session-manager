/**
 * chatRunner-epic-state-poke.test.cjs — a non-silent chat turn pokes the Epic
 * outside-state emitter when it is accepted and again when its lane frees (the
 * only moments that time 'working' / 'needs_input'); a silent probe pokes
 * neither time. A finished turn pokes once more when its exchanges row is
 * written, and every poke carries the session's id, not the chat id. Also: scheduler.remote.listJobRowsSettled resolves only after
 * a pending mutate() has written its rows.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/chatRunner-epic-state-poke.test.cjs
 */

'use strict';

delete process.env.SM_CHAT_CONCURRENCY;

import { test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const originalHome = process.env.HOME;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-epic-state-poke-home-'));
process.env.HOME = tmpHome;

// The real spawn path (executor null) runs this stub: a prompt with ASK_NOW ends on a question.
// The shared setup removes stubs after every test, so each spawning test writes its own.
const useStub = () => { process.env.SM_CLAUDE_BIN = require('../../../tests/helpers/claudeStub.cjs').writeClaudeStub({
  body: `const ask = readPrompt().includes('ASK_NOW');
const result = ask ? 'Part done.\\n<<<SM_NEEDS_INPUT>>>\\n{"questions":["Which one?"]}' : 'All done.';
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result }) + '\\n');
process.exit(0);`,
}); };

// exchanges.cjs takes `summarize` out of its module at load, so stub it before chatRunner is required.
let summarizeImpl = async () => ({ summary: 's', model: 'stub' });
require('../lib/summarize.cjs').summarize = (text) => summarizeImpl(text);

const emitter = require('../lib/epic/epicStateEmitter.cjs');
const { readEpicEvents } = require('../lib/epic/epicEventLog.cjs');
const cr = require('../chatRunner.cjs');

const realPoke = emitter.pokeEpicState;
const scratchCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-epic-state-poke-'));
const EPIC = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee';

let poke;
beforeAll(() => {
  poke = vi.fn();
  emitter.pokeEpicState = poke;
});

afterEach(() => {
  cr.__setExecutor(null);
  cr.__resetQueueForTests();
  poke.mockClear();
});

afterAll(() => {
  emitter.pokeEpicState = realPoke;
  process.env.HOME = originalHome;
  fs.rmSync(scratchCwd, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

async function waitFor(fn, tries = 200) {
  for (let i = 0; i < tries; i++) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('a non-silent turn pokes at acceptance and again when it settles', async () => {
  const gate = deferred();
  let started = false;
  cr.__setExecutor(() => { started = true; return gate.promise; });

  const res = cr.run({ tabId: EPIC, sessionId: EPIC, prompt: 'hi', cwd: scratchCwd, resume: false });
  expect(res.accepted).toBe(true);
  expect(poke).toHaveBeenCalledTimes(1);
  expect(poke).toHaveBeenLastCalledWith(scratchCwd, EPIC);

  await waitFor(() => started);
  expect(started).toBe(true);
  expect(poke).toHaveBeenCalledTimes(1); // still running: no settle poke yet

  gate.resolve();
  expect(await waitFor(() => poke.mock.calls.length >= 2)).toBe(true);
  expect(poke).toHaveBeenCalledTimes(2);
  expect(poke).toHaveBeenLastCalledWith(scratchCwd, EPIC);
});

test('a silent probe pokes neither at acceptance nor at settle', async () => {
  let done = false;
  cr.__setExecutor(() => Promise.resolve().then(() => { done = true; }));

  const res = cr.run({ tabId: EPIC, sessionId: EPIC, prompt: '/context', cwd: scratchCwd, resume: true, silent: true });
  expect(res.accepted).toBe(true);
  await waitFor(() => done);
  await new Promise((r) => setTimeout(r, 30));
  expect(done).toBe(true);
  expect(poke).not.toHaveBeenCalled();
});

test('a throwing emitter never alters a turn', async () => {
  poke.mockImplementation(() => { throw new Error('boom'); });
  let done = false;
  cr.__setExecutor(() => Promise.resolve().then(() => { done = true; }));
  const res = cr.run({ tabId: EPIC, sessionId: EPIC, prompt: 'hi again', cwd: scratchCwd, resume: true });
  expect(res).toMatchObject({ accepted: true });
  await waitFor(() => poke.mock.calls.length >= 2);
  expect(done).toBe(true);
  poke.mockReset();
});

test('listJobRowsSettled resolves only after a pending mutate() has written its rows', async () => {
  const sched = require('../scheduler.cjs');
  const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-epic-state-settled-'));
  try {
    const slugDir = path.join(tmpHome, '.claude', 'projects', `fake-slug-${path.basename(projectCwd)}`);
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd: projectCwd }) + '\n');
    const qp = path.join(projectCwd, 'session-manager-operations', 'scheduler', 'state', 'queue.json');
    fs.mkdirSync(path.dirname(qp), { recursive: true });
    const slug = `4304-settled-${process.pid}`;
    fs.writeFileSync(qp, JSON.stringify({ jobs: [{ slug, status: 'pending', cwd: projectCwd, agentType: 'dev-lead' }] }, null, 2));

    const before = await sched.remote.listJobRows();
    expect(before.find((j) => j.slug === slug)?.status).toBe('pending');

    const gate = deferred();
    const mut = sched._mutateForTests(async (st) => {
      await gate.promise;
      const row = st.jobs.find((j) => j.slug === slug);
      row.status = 'running';
    });

    let settled = null;
    const p = sched.remote.listJobRowsSettled().then((rows) => { settled = rows; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBeNull(); // still waiting on the pending mutate

    gate.resolve();
    await mut;
    await p;
    expect(settled.find((j) => j.slug === slug)?.status).toBe('running');
  } finally {
    fs.rmSync(projectCwd, { recursive: true, force: true });
  }
});

/** Give `cwd` one open session whose own id differs from its chat id. */
function writeSession(cwd, id, claudeSessionId) {
  const dir = path.join(cwd, 'session-manager-operations', 'prompt-sessions');
  fs.mkdirSync(dir, { recursive: true });
  const row = { id, cwd, goalText: 'Two ids', claudeSessionId, status: 'active', tag: 'feature', createdAt: '2026-12-01T00:00:00.000Z' };
  fs.writeFileSync(path.join(dir, 'active-index.json'), JSON.stringify({ sessions: { [id]: row }, events: {} }));
}

const CHAT = 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSION = 'two-ids-4d5e6f';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('two ids: pokes carry the session id, and one more follows when recordExchange resolves or rejects', async () => {
  useStub();
  const cwd = fs.mkdtempSync(path.join(scratchCwd, 'ids-'));
  writeSession(cwd, SESSION, CHAT);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const realSummarize = summarizeImpl;
  try {
    for (const prompt of ['ASK_NOW', 'just do it']) {
      for (const fails of [false, true]) {
        poke.mockClear();
        const gate = deferred();
        summarizeImpl = async () => { await gate.promise; if (fails) throw new Error('no summary'); return { summary: 's', model: 'stub' }; };
        cr.run({ tabId: SESSION, sessionId: CHAT, prompt, cwd, resume: false });
        expect(await waitFor(() => poke.mock.calls.length >= 2, 1000)).toBe(true);
        await delay(50);
        expect(poke).toHaveBeenCalledTimes(2); // the row is not written yet
        gate.resolve();
        expect(await waitFor(() => poke.mock.calls.length >= 3)).toBe(true);
        await delay(30);
        expect(poke.mock.calls).toEqual([[cwd, SESSION], [cwd, SESSION], [cwd, SESSION]]);
      }
    }
  } finally {
    summarizeImpl = realSummarize;
    logged.mockRestore();
  }
}, 30_000);

test('real emitter, two ids, slow summary: a question leads to needs_input and the next turn leads out of it', async () => {
  useStub();
  const cwd = fs.mkdtempSync(path.join(scratchCwd, 'real-'));
  writeSession(cwd, SESSION, CHAT);
  const realSummarize = summarizeImpl;
  summarizeImpl = async () => { await delay(300); return { summary: 's', model: 'stub' }; }; // far past the debounce
  emitter._resetForTests();
  emitter.configureEpicStateEmitter({ debounceMs: 10, isTabBusy: cr.isTabBusy, projectRoots: () => [cwd] });
  emitter.startEpicStateEmitter();
  poke.mockImplementation(realPoke);
  const changes = async () => (await readEpicEvents(cwd, SESSION, { kinds: ['epic.state_changed'] })).events;
  const exchangesFile = path.join(cwd, 'session-manager-operations', 'prompt-sessions', 'exchanges.jsonl');
  const turn = async (prompt, resume, n) => {
    cr.run({ tabId: SESSION, sessionId: CHAT, prompt, cwd, resume, origin: 'human' });
    expect(await waitFor(() => fs.existsSync(exchangesFile) && fs.readFileSync(exchangesFile, 'utf8').trim().split('\n').length === n, 1000)).toBe(true);
    await delay(50); // the poke that follows the row
    await emitter._settleForTests();
  };
  try {
    await turn('ASK_NOW', false, 1);
    const asked = await changes();
    expect(asked.at(-1)).toMatchObject({ epicId: SESSION, to: 'needs_input' });

    await turn('the first one', true, 2);
    const after = (await changes()).slice(asked.length);
    expect(after.some((e) => e.from === 'needs_input')).toBe(true);
    expect(after.at(-1).to).not.toBe('needs_input');

    expect(fs.readdirSync(path.join(cwd, 'session-manager-operations', 'events')).filter((n) => n === CHAT)).toEqual([]);
  } finally {
    summarizeImpl = realSummarize;
    poke.mockReset();
    emitter._resetForTests();
  }
}, 30_000);
