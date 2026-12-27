'use strict';
const { EventEmitter } = require('events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const epicOps = require('../ops/epic.cjs');
const config = require('../../../config.cjs');
const { activeIndexPath, readActiveIndex } = require('../../epic/epicMint.cjs');
const { computeEpicOutsideState } = require('../../epic/epicOutsideState.cjs');

function mkReq(body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
  return req;
}
function mkRes() {
  const res = { status: 0, body: null };
  res.writeHead = (s) => { res.status = s; };
  res.setHeader = () => {};
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

const NOTE = 'runs after your turn ends; check epic status afterwards';

function setup(over = {}) {
  const routes = {};
  const calls = [];
  const sent = [];
  const sessions = {
    own: { id: 'own', status: 'active', claudeSessionId: 'own' },
    prop: { id: 'prop', status: 'proposed', claudeSessionId: 'prop' },
    wt: { id: 'wt', status: 'active', claudeSessionId: 'wt', worktree: { branch: 'sm-epic/wt', dir: '/p/wt', status: 'active' } },
    ...(over.sessions || {}),
  };
  const rec = (name, ret) => (...a) => { calls.push([name, ...a]); return typeof ret === 'function' ? ret(...a) : ret; };
  const epicImpl = {
    validatePath: (p) => p,
    readActiveIndex: () => ({ sessions }),
    readArchived: (cwd, id) => (id === 'done' ? { exists: true, data: { status: 'completed', session: { id: 'done', claudeSessionId: 'done' } } } : { exists: false, data: null }),
    listArchived: rec('listArchived', { ok: true, ids: ['done'] }),
    readSessionTranscript: rec('readSessionTranscript', { exists: true, text: '{}' }),
    reopenEpicWithReason: rec('reopenEpicWithReason', { ok: true, session: { status: 'active' }, alreadyOpen: false }),
    recordOwnerComment: rec('recordOwnerComment', { ok: true }),
    sendBack: rec('sendBack', { ok: true, delivery: 'x', recorded: { ok: true } }),
    mergeToMain: rec('mergeToMain', { ok: true, status: 'merged', integrated: true }),
    setWorktreeDisabled: rec('setWorktreeDisabled', (_c, d) => d),
    postSessionNote: rec('postSessionNote', (a) => ({ app: 'session.p', id: 'own:1', title: a.step, why: a.why ?? '', status: 'open', createdAt: '2026-12-26T00:00:00.000Z' })),
    clearSessionNotes: rec('clearSessionNotes', 1),
    ...(over.epicImpl || {}),
  };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: epicOps,
    resolveProjectContext: ({ originClaudeSessionId }) => (originClaudeSessionId === 'own'
      ? { epicId: 'own', cwd: '/p' } : originClaudeSessionId === 'prop' ? { epicId: 'prop', cwd: '/p' } : { epicId: null, cwd: null }),
    findHumanWords: (s, q) => (q.startsWith('yes') ? { text: q, at: 1, via: 'prompt', key: `${s}|1|${q}` } : null),
    appendAuditEvent: () => {},
    sendToRenderer: over.sendToRenderer || ((ch, p) => { sent.push([ch, p]); return true; }),
    epicImpl,
    onNeedsYouChanged: 'onNeedsYouChanged' in over ? over.onNeedsYouChanged : rec('changed'),
  });
  const call = async (kind, body) => {
    const res = mkRes();
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  const set = (op, args, extra = {}) => call('set', { op, args, originClaudeSessionId: 'own', ...extra });
  const get = (op, args) => call('get', { op, args, originClaudeSessionId: 'own' });
  return { set, get, calls, sent };
}

test('registers every epic op with the right kind and quote default', () => {
  const by = Object.fromEntries(epicOps.map((o) => [o.name, o]));
  for (const n of ['epic.complete', 'epic.needs_you', 'epic.worktree_set']) expect(by[n].humanQuote).toBe(false);
  for (const n of ['epic.approve', 'epic.discard', 'epic.reopen', 'epic.comment', 'epic.accept_refuted', 'epic.send_back', 'epic.merge']) {
    expect(by[n].kind).toBe('set');
    expect(by[n].humanQuote).toBe(true);
  }
  expect(by['epic.archived'].kind).toBe('get');
  expect(by['epic.transcript'].kind).toBe('get');
});

describe('epic.complete (was POST /admin/epic/mark-completed)', () => {
  test('own active Epic → handed to renderer, scheduled', async () => {
    const { set, sent } = setup();
    const r = await set('epic.complete', {});
    expect(r.status).toBe(200);
    expect(r.body.result).toEqual({ scheduled: true, note: NOTE });
    expect(sent).toEqual([['promptSessions:agentRequest', { action: 'complete', cwd: '/p', epicId: 'own', claudeSessionId: 'own' }]]);
  });
  test('wrong Epic → op_failed not_own_epic', async () => {
    const { set, sent } = setup();
    const r = await set('epic.complete', { epicId: 'prop' });
    expect(r.status).toBe(500);
    expect(r.body.reason).toMatch(/not_own_epic/);
    expect(sent).toEqual([]);
  });
  test('non-Epic caller → 403 caller_not_interactive', async () => {
    const r = await setup().set('epic.complete', {}, { originClaudeSessionId: 'job' });
    expect(r.status).toBe(403);
  });
  test('proposed → not_active; completed → already_completed', async () => {
    let r = await setup().set('epic.complete', {}, { originClaudeSessionId: 'prop' });
    expect(r.body.reason).toMatch(/not_active/);
    r = await setup({ sessions: { own: { id: 'own', status: 'completed' } } }).set('epic.complete', {});
    expect(r.body.reason).toMatch(/already_completed/);
  });
  test('no live window → app_window_unavailable', async () => {
    const r = await setup({ sendToRenderer: () => false }).set('epic.complete', {});
    expect(r.status).toBe(500);
    expect(r.body.reason).toMatch(/app_window_unavailable/);
  });
});

describe('epic.needs_you', () => {
  const op = epicOps.find((o) => o.name === 'epic.needs_you');

  test('step posts a note for the calling session, then refreshes Home', async () => {
    const s = setup();
    const r = await s.set('epic.needs_you', { step: 'Sign in to npm', why: 'The release waits on it' });
    expect(r.status).toBe(200);
    expect(r.body.result).toEqual({ title: 'Sign in to npm', createdAt: '2026-12-26T00:00:00.000Z' });
    expect(s.calls).toEqual([
      ['postSessionNote', { cwd: '/p', epicId: 'own', sessionId: 'own', step: 'Sign in to npm', why: 'The release waits on it' }],
      ['changed'],
    ]);
  });
  test('a second step goes to the store again, which replaces the first', async () => {
    const s = setup();
    await s.set('epic.needs_you', { step: 'one' });
    const r = await s.set('epic.needs_you', { step: 'two' });
    expect(r.body.result.title).toBe('two');
    expect(s.calls.map(([n, a]) => [n, a && a.step])).toEqual([
      ['postSessionNote', 'one'], ['changed', undefined], ['postSessionNote', 'two'], ['changed', undefined],
    ]);
  });
  test('clear takes the note back; nothing to clear does not refresh', async () => {
    const s = setup();
    const r = await s.set('epic.needs_you', { clear: true });
    expect(r.body.result).toEqual({ cleared: 1 });
    expect(s.calls).toEqual([['clearSessionNotes', { sessionId: 'own', from: 'session' }], ['changed']]);
    const none = setup({ epicImpl: { clearSessionNotes: async () => 0 } });
    expect((await none.set('epic.needs_you', { clear: true })).body.result).toEqual({ cleared: 0 });
    expect(none.calls).toEqual([]);
  });
  test("a new step and a clear leave the app's note about the session open", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'epic-needs-you-'));
    vi.stubEnv('SM_SCHEDULER_HOME', home);
    try {
      const store = require('../../feedback-remote/needsYouStore.cjs');
      const s = setup({ epicImpl: { postSessionNote: store.postSessionNote, clearSessionNotes: store.clearSessionNotes } });
      const titles = async () => (await store.listNeedsYou({ status: 'open' })).map((i) => i.title);
      await store.postSessionNote({ cwd: '/p', epicId: 'own', sessionId: 'own', step: 'From the app', from: 'app' });
      await s.set('epic.needs_you', { step: 'one' });
      await s.set('epic.needs_you', { step: 'two' });
      expect(await titles()).toEqual(['From the app', 'two']);
      expect((await s.set('epic.needs_you', { clear: true })).body.result).toEqual({ cleared: 1 });
      expect(await titles()).toEqual(['From the app']);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test('works when no refresh callback is wired', async () => {
    const s = setup({ onNeedsYouChanged: undefined });
    expect((await s.set('epic.needs_you', { step: 'x' })).status).toBe(200);
    expect((await s.set('epic.needs_you', { clear: true })).status).toBe(200);
  });
  test.each([[{ step: 'x' }], [{ clear: true }]])('without an Epic %j is refused and touches nothing', async (args) => {
    const s = setup();
    expect((await s.set('epic.needs_you', args, { originClaudeSessionId: 'job' })).status).toBe(403);
    const store = vi.fn();
    const ctx = { originClaudeSessionId: 'job', epicId: null, cwd: '/p', deps: { epicImpl: { postSessionNote: store, clearSessionNotes: store } } };
    await expect((async () => op.run(args, ctx))()).rejects.toThrow(/epic_not_found/);
    expect(store).not.toHaveBeenCalled();
    expect(s.calls).toEqual([]);
  });
  test.each([
    ['both forms', { step: 'x', clear: true }],
    ['why beside clear', { why: 'x', clear: true }],
    ['neither form', {}],
    ['why alone', { why: 'x' }],
    ['clear:false', { clear: false }],
    ['an empty step', { step: '' }],
    ['a blank step', { step: '  ' }],
    ['a step of 201 characters', { step: 'x'.repeat(201) }],
    ['a step with a line break', { step: 'a\nb' }],
    ['a step with a carriage return', { step: 'a\rb' }],
    ['a why of 1001 characters', { step: 'x', why: 'x'.repeat(1001) }],
    ['another session', { step: 'x', epicId: 'prop' }],
    ['another project', { step: 'x', cwd: '/q' }],
  ])('refuses %s with invalid_args', async (_n, args) => {
    const s = setup();
    const r = await s.set('epic.needs_you', args);
    expect([r.status, r.body.error]).toEqual([400, 'invalid_args']);
    expect(s.calls).toEqual([]);
  });
  test('accepts the longest step and why', async () => {
    expect((await setup().set('epic.needs_you', { step: 'x'.repeat(200), why: 'y'.repeat(1000) })).status).toBe(200);
  });
  test('a store limit error is the reason, with no refresh', async () => {
    const s = setup({ epicImpl: { postSessionNote: async () => { throw Object.assign(new Error('session.p already has 10 open Needs you items.'), { code: 'NEEDS_YOU_LIMIT' }); } } });
    const r = await s.set('epic.needs_you', { step: 'x' });
    expect(r.status).toBe(500);
    expect(r.body).toMatchObject({ error: 'op_failed', code: 'NEEDS_YOU_LIMIT', reason: 'session.p already has 10 open Needs you items.' });
    expect(s.calls).toEqual([]);
  });
  test('ops.list says when to use it and what clears it', async () => {
    const row = (await setup().get('ops.list', {})).body.result.find((o) => o.name === 'epic.needs_you');
    for (const re of [/nobody watches/, /one note per session/i, /new one replaces/, /next chat message/, /Done on Home/]) expect(row.summary).toMatch(re);
    expect(Object.keys(row.args.properties).sort()).toEqual(['clear', 'step', 'why']);
  });
});

describe('epic.approve / epic.discard', () => {
  test('approve needs a human quote', async () => {
    const r = await setup().set('epic.approve', { epicId: 'prop' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('human_request_unverified');
  });
  test('approve proposed → renderer', async () => {
    const { set, sent } = setup();
    const r = await set('epic.approve', { epicId: 'prop' }, { humanRequestQuote: 'yes' });
    expect(r.body.result).toEqual({ scheduled: true, note: NOTE });
    expect(sent[0]).toEqual(['promptSessions:agentRequest', { action: 'approve', cwd: '/p', epicId: 'prop', claudeSessionId: 'prop' }]);
  });
  test('approve refuses non-proposed; unknown → epic_not_found', async () => {
    let r = await setup().set('epic.approve', { epicId: 'own' }, { humanRequestQuote: 'yes' });
    expect(r.body.reason).toMatch(/not_proposed/);
    r = await setup().set('epic.approve', { epicId: 'nope' }, { humanRequestQuote: 'yes' });
    expect(r.body.reason).toMatch(/epic_not_found/);
  });
  test('discard → renderer; completed refused; no window → fail', async () => {
    const s = setup();
    const r = await s.set('epic.discard', { epicId: 'prop' }, { humanRequestQuote: 'yes' });
    expect(r.body.result.scheduled).toBe(true);
    expect(s.sent[0][1].action).toBe('discard');
    expect((await setup().set('epic.discard', { epicId: 'done' }, { humanRequestQuote: 'yes' })).body.reason).toMatch(/already_completed/);
    expect((await setup({ sendToRenderer: () => false }).set('epic.discard', { epicId: 'prop' }, { humanRequestQuote: 'yes' })).body.reason).toMatch(/app_window_unavailable/);
  });
});

describe('epic.approve / epic.discard with a list', () => {
  const sessions = { prop2: { id: 'prop2', status: 'proposed', claudeSessionId: 'c2' } };
  const yes = { humanRequestQuote: 'yes' };
  const LIST = { epics: [{ epicId: 'prop' }, { epicId: 'prop2', cwd: '/q' }] };

  test.each(['approve', 'discard'])('%s hands every entry to the renderer in order', async (action) => {
    const s = setup({ sessions });
    const r = await s.set(`epic.${action}`, LIST, yes);
    expect(r.status).toBe(200);
    expect(r.body.result).toEqual({ scheduled: true, note: NOTE, epics: [{ epicId: 'prop', cwd: '/p' }, { epicId: 'prop2', cwd: '/q' }] });
    expect(s.sent.map(([, p]) => p)).toEqual([
      { action, cwd: '/p', epicId: 'prop', claudeSessionId: 'prop' },
      { action, cwd: '/q', epicId: 'prop2', claudeSessionId: 'c2' },
    ]);
  });

  test.each([
    ['both forms', { epicId: 'prop', epics: [{ epicId: 'prop2' }] }],
    ['cwd beside a list', { cwd: '/p', epics: [{ epicId: 'prop' }] }],
    ['neither form', {}],
    ['cwd alone', { cwd: '/p' }],
    ['an empty list', { epics: [] }],
    ['21 entries', { epics: Array.from({ length: 21 }, (_, i) => ({ epicId: `e${i}` })) }],
    ['the same session twice', { epics: [{ epicId: 'prop' }, { epicId: 'prop' }] }],
    ['the same session twice, once with its project named', { epics: [{ epicId: 'prop' }, { epicId: 'prop', cwd: '/p' }] }],
    ['an unknown key', { epicId: 'prop', bogus: 1 }],
  ])('refuses %s with invalid_args', async (_n, args) => {
    for (const op of ['epic.approve', 'epic.discard']) {
      const s = setup({ sessions });
      const r = await s.set(op, args, yes);
      expect([r.status, r.body.error]).toEqual([400, 'invalid_args']);
      expect(s.sent).toEqual([]);
    }
  });

  test('accepts 20 entries', async () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`e${i}`, { id: `e${i}`, status: 'proposed' }]));
    const s = setup({ sessions: many });
    const r = await s.set('epic.approve', { epics: Object.keys(many).map((epicId) => ({ epicId })) }, yes);
    expect(r.status).toBe(200);
    expect(s.sent).toHaveLength(20);
  });

  test.each([
    ['epic.approve', 'own', /not_proposed: own is active/],
    ['epic.approve', 'nope', /epic_not_found: nope/],
    ['epic.discard', 'done', /already_completed: done/],
  ])('%s: one bad entry (%s) names it and sends nothing', async (op, epicId, reason) => {
    const s = setup({ sessions });
    const r = await s.set(op, { epics: [{ epicId: 'prop' }, { epicId }] }, yes);
    expect(r.status).toBe(500);
    expect(r.body.reason).toMatch(reason);
    expect(s.sent).toEqual([]);
  });

  test('a refused path names the session and sends nothing', async () => {
    const s = setup({ sessions, epicImpl: { validatePath: (p) => { if (p === '/bad') throw new Error('Path outside allowed boundaries: /bad'); return p; } } });
    const r = await s.set('epic.approve', { epics: [{ epicId: 'prop' }, { epicId: 'prop2', cwd: '/bad' }] }, yes);
    expect(r.body.reason).toMatch(/prop2.*outside allowed boundaries/);
    expect(s.sent).toEqual([]);
  });

  test('one answer covers one list; a refused list leaves the answer usable', async () => {
    const s = setup({ sessions });
    expect((await s.set('epic.approve', { epics: [{ epicId: 'prop' }, { epicId: 'own' }] }, yes)).status).toBe(500);
    expect((await s.set('epic.approve', LIST, yes)).status).toBe(200);
    const again = await s.set('epic.approve', { epicId: 'prop' }, yes);
    expect([again.status, again.body.error]).toEqual([409, 'request_already_used']);
    expect(s.sent).toHaveLength(2);
  });

  test('ops.list shows both forms', async () => {
    const list = (await setup().get('ops.list', {})).body.result;
    for (const n of ['epic.approve', 'epic.discard']) {
      const row = list.find((o) => o.name === n);
      expect(row.summary).toMatch(/one target .*or a list/i);
      expect(Object.keys(row.args.properties).sort()).toEqual(['cwd', 'epicId', 'epics']);
    }
  });
});

describe('main-function ops', () => {
  test('reopen calls reopenEpicWithReason as the user; missing quote refused', async () => {
    const s = setup();
    expect((await s.set('epic.reopen', { epicId: 'done' })).status).toBe(403);
    const r = await s.set('epic.reopen', { epicId: 'done' }, { humanRequestQuote: 'yes' });
    expect(r.body.result).toEqual({ epicId: 'done', alreadyOpen: false, status: 'active' });
    expect(s.calls).toContainEqual(['reopenEpicWithReason', { cwd: '/p', epicId: 'done', reason: 'Reopened by an agent.', by: 'user' }]);
  });
  test('a failed reopen keeps its code and message', async () => {
    const s = setup({ epicImpl: { reopenEpicWithReason: () => ({ ok: false, code: 'transcript_missing', message: 'gone' }) } });
    const r = await s.set('epic.reopen', { epicId: 'done' }, { humanRequestQuote: 'yes' });
    expect(r.body.reason).toMatch(/transcript_missing: gone/);
  });
  test('comment + send_back call ownerComment', async () => {
    const s = setup();
    await s.set('epic.comment', { epicId: 'prop', comment: 'hi' }, { humanRequestQuote: 'yes' });
    expect(s.calls).toContainEqual(['recordOwnerComment', { cwd: '/p', epicId: 'prop', comment: 'hi', mode: 'approve' }]);
    const r = await s.set('epic.send_back', { epicId: 'prop', comment: 'no' }, { humanRequestQuote: 'yes' });
    expect(r.body.result.ok).toBe(true);
    expect(s.calls).toContainEqual(['sendBack', { cwd: '/p', epicId: 'prop', comment: 'no' }]);
    const bad = await setup({ epicImpl: { recordOwnerComment: () => ({ ok: false, error: 'x' }) } })
      .set('epic.comment', { epicId: 'prop', comment: 'hi' }, { humanRequestQuote: 'yes' });
    expect(bad.body.reason).toMatch(/comment_failed/);
  });
  test('merge uses the row worktree and keeps the checkout of an active Epic; no worktree refused', async () => {
    const s = setup();
    const r = await s.set('epic.merge', { epicId: 'wt' }, { humanRequestQuote: 'yes merge wt' });
    expect(r.body.result.status).toBe('merged');
    expect(s.calls).toContainEqual(['mergeToMain', '/p', 'wt', 'sm-epic/wt', '/p/wt', undefined, { keepCheckout: true }]);
    expect((await s.set('epic.merge', { epicId: 'own' }, { humanRequestQuote: 'yes merge own' })).body.reason).toMatch(/no_active_worktree/);
  });
  test('merge does not keep the checkout of an archived, completed Epic', async () => {
    const worktree = { branch: 'sm-epic/old', dir: '/p/old', status: 'active' };
    const s = setup({ epicImpl: {
      readArchived: (_cwd, id) => (id === 'old'
        ? { exists: true, data: { status: 'completed', session: { id: 'old', claudeSessionId: 'old', worktree } } }
        : { exists: false, data: null }),
    } });
    const r = await s.set('epic.merge', { epicId: 'old' }, { humanRequestQuote: 'yes merge old' });
    expect(r.body.result.status).toBe('merged');
    expect(s.calls).toContainEqual(['mergeToMain', '/p', 'old', 'sm-epic/old', '/p/old', undefined, { keepCheckout: false }]);
  });
  test('worktree_set needs no quote; explicit cwd wins', async () => {
    const s = setup();
    const r = await s.set('epic.worktree_set', { disabled: true, cwd: '/q' });
    expect(r.body.result).toEqual({ disabled: true });
    expect(s.calls).toContainEqual(['setWorktreeDisabled', '/q', true]);
  });
});

// Real files and the real event writer: only the project-registry checks are replaced.
describe('epic.accept_refuted', () => {
  const yes = { humanRequestQuote: 'yes, fine as it is' };
  const at = (n) => `2026-01-01T00:0${n}:00.000Z`;
  const ev = (n, over) => ({ id: `e${n}`, promptSessionId: 'own', kind: 'response', causedByEventId: null, at: at(n), text: '', ...over });
  const checkin = ev(1, { prdSlug: '12-foo', outcome: 'completed', validation: 'unvalidated' });
  const refuted = ev(2, { prdSlug: '12-foo', outcome: 'completed', validation: 'refuted', reason: 'too slow', validator: '13-validate-x' });
  const verified = ev(3, { prdSlug: '12-foo', outcome: 'completed', validation: 'verified', validator: '15-validate-y' });
  let cwd;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-accept-refuted-'));
    config.addAllowedRoot(cwd);
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const archiveFile = (id) => path.join(path.dirname(activeIndexPath(cwd)), `${id}.json`);
  const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
  const openSession = (events) => write(activeIndexPath(cwd), { sessions: { own: { id: 'own', cwd, status: 'active' } }, events: { own: events } });
  const closedSession = (events) => write(archiveFile('old'), { status: 'completed', archivedAt: at(5), session: { id: 'old', cwd, status: 'completed' }, events });
  const real = (over) => setup({ epicImpl: {
    readActiveIndex,
    readArchived: (_c, id) => (fs.existsSync(archiveFile(id)) ? { exists: true, data: JSON.parse(fs.readFileSync(archiveFile(id), 'utf8')) } : { exists: false, data: null }),
    ...over,
  } });
  const openEvents = () => readActiveIndex(cwd).events.own;
  const TEXT = 'Validation VERIFIED: 12-foo — accepted by the owner: Fast enough';

  test('needs a human quote', async () => {
    openSession([checkin, refuted]);
    const r = await real().set('epic.accept_refuted', { cwd, prd: 'foo', note: 'Fast enough' });
    expect([r.status, r.body.error]).toEqual([403, 'human_request_unverified']);
    expect(openEvents()).toHaveLength(2);
  });

  test.each(['foo', '12-foo'])('open session, prd %s: appends one owner verdict and unblocks', async (prd) => {
    openSession([checkin, refuted]);
    const session = { id: 'own', status: 'active' };
    expect(computeEpicOutsideState({ session, events: openEvents() }).blocked).toMatchObject({ kind: 'refuted', prds: [{ slug: 'foo' }] });
    const r = await real().set('epic.accept_refuted', { cwd, prd, note: ' Fast enough ' }, yes);
    expect(r.body.result).toEqual({ epicId: 'own', prd: '12-foo', accepted: true });
    const events = openEvents();
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ kind: 'response', prdSlug: '12-foo', validation: 'verified', validator: 'owner', reason: 'Fast enough', text: TEXT });
    expect(computeEpicOutsideState({ session, events })).toMatchObject({ state: 'verified', blocked: null, refuted: [], verified: ['foo'] });
  });

  test('closed session: appends one owner verdict to its archive', async () => {
    openSession([checkin]);
    closedSession([checkin, refuted]);
    const r = await real().set('epic.accept_refuted', { epicId: 'old', cwd, prd: 'foo', note: 'Fast enough' }, yes);
    expect(r.status).toBe(200);
    const { events } = JSON.parse(fs.readFileSync(archiveFile('old'), 'utf8'));
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ prdSlug: '12-foo', validation: 'verified', validator: 'owner', reason: 'Fast enough', text: TEXT });
    expect(computeEpicOutsideState({ session: { id: 'old', status: 'completed' }, events }).refuted).toEqual([]);
    expect(openEvents()).toHaveLength(1);
  });

  test.each([
    ['no verdict', [checkin]],
    ['a newer verified verdict', [checkin, refuted, verified]],
    ['only another PRD refuted', [checkin, { ...refuted, prdSlug: '14-bar' }]],
  ])('refused with %s', async (_n, events) => {
    openSession(events);
    const r = await real().set('epic.accept_refuted', { cwd, prd: 'foo', note: 'ok' }, yes);
    expect(r.status).toBe(500);
    expect(r.body.reason).toMatch(/not_refuted: foo/);
    expect(openEvents()).toEqual(events);
  });

  test('refused for an unknown session', async () => {
    openSession([checkin, refuted]);
    const r = await real().set('epic.accept_refuted', { epicId: 'nope', cwd, prd: 'foo', note: 'ok' }, yes);
    expect(r.body.reason).toMatch(/epic_not_found/);
  });

  test('a failed write is an error, not a success', async () => {
    openSession([checkin, refuted]);
    const r = await real({ appendVerdict: async () => ({ ok: false, reason: 'error' }) }).set('epic.accept_refuted', { cwd, prd: 'foo', note: 'ok' }, yes);
    expect(r.status).toBe(500);
    expect(r.body.reason).toMatch(/accept_failed: error/);
  });

  test.each([['empty', ''], ['blank', '  '], ['two lines', 'a\nb'], ['301 characters', 'x'.repeat(301)]])('refuses a note that is %s', async (_n, note) => {
    const r = await real().set('epic.accept_refuted', { cwd, prd: 'foo', note }, yes);
    expect([r.status, r.body.error]).toEqual([400, 'invalid_args']);
  });

  test('ops.list says when to use it and points repairs at a fix PRD', async () => {
    const row = (await setup().get('ops.list', {})).body.result.find((o) => o.name === 'epic.accept_refuted');
    expect(row.humanQuote).toBe(true);
    for (const re of [/owner said the result is fine as it is/, /fix PRD/]) expect(row.summary).toMatch(re);
  });
});

describe('gets', () => {
  test('archived list + one', async () => {
    const s = setup();
    expect((await s.get('epic.archived', {})).body.result).toEqual({ ok: true, ids: ['done'] });
    expect((await s.get('epic.archived', { epicId: 'done' })).body.result.status).toBe('completed');
    expect((await s.get('epic.archived', { epicId: 'nope' })).body.reason).toMatch(/epic_not_found/);
  });
  test('transcript reads by claudeSessionId', async () => {
    const s = setup();
    const r = await s.get('epic.transcript', { epicId: 'own' });
    expect(r.body.result).toEqual({ exists: true, text: '{}' });
    expect(s.calls).toContainEqual(['readSessionTranscript', '/p', 'own']);
    expect((await s.get('epic.transcript', { epicId: 'nope' })).body.reason).toMatch(/epic_not_found/);
  });
});
