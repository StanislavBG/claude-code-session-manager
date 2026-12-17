'use strict';
const { EventEmitter } = require('events');
const { registerAgentOpsRoutes } = require('../agentOps.cjs');
const mediaOps = require('../ops/media.cjs');

function mkReq(body) {
  const req = new EventEmitter();
  req.destroy = () => {};
  setImmediate(() => { req.emit('data', Buffer.from(body)); req.emit('end'); });
  return req;
}
function mkRes() {
  const res = { status: 0, body: null };
  res.writeHead = (s) => { res.status = s; };
  res.end = (b) => { res.body = JSON.parse(b); };
  return res;
}

const FNS = ['videoReviews', 'videoDecide', 'videoRetry', 'videoRebuild', 'stylesList', 'stylesSave', 'stylesDelete',
  'scriptSwitch', 'voiceApprove', 'voiceUnapprove', 'voiceDelete', 'siteDrainNow', 'siteLinkEpic', 'siteRemove',
  'customerLinkEpic', 'customerPull', 'customerMarkSeen', 'customerRefreshStatus'];

function setup() {
  const routes = {};
  const calls = [];
  const mediaImpl = {};
  for (const f of FNS) mediaImpl[f] = (a) => { calls.push([f, a]); return { fn: f, token: 'SECRET', nested: { deviceToken: 'x' } }; };
  registerAgentOpsRoutes({ registerRoute: (m, p, h) => { routes[p] = h; } }, {
    ops: mediaOps,
    resolveProjectContext: () => ({ epicId: 'E1', cwd: '/p' }),
    findHumanPromptContaining: (s, q) => (q === 'yes' ? { text: q, at: 1 } : null),
    findAffirmedQuestion: () => null,
    appendAuditEvent: () => {},
    mediaImpl,
  });
  let n = 0;
  const call = async (kind, op, args, quote) => {
    const res = mkRes();
    const body = { op, args, originClaudeSessionId: `s${n++}`, ...(quote ? { humanRequestQuote: quote } : {}) };
    await routes[`/admin/ops/${kind}`](mkReq(JSON.stringify(body)), res);
    return res;
  };
  return { call, calls };
}

const C = { cwd: '/p' };
const E = 'e1';
const H = 'FB-ABCDE';
const CASES = [
  ['video.reviews', 'get', C, 'videoReviews'],
  ['video.styles', 'get', C, 'stylesList'],
  ['video.script_switch', 'get', C, 'scriptSwitch'],
  ['video.review_decide', 'set', { ...C, entryId: E, decision: 'approve' }, 'videoDecide'],
  ['video.review_retry', 'set', { ...C, entryId: E }, 'videoRetry'],
  ['video.styles_save', 'set', { ...C, name: 'n', base: 'kinetic', referenceEntryId: E }, 'stylesSave'],
  ['voice.approve', 'set', { ...C, voiceId: 'v1' }, 'voiceApprove'],
  ['voice.unapprove', 'set', { ...C, voiceId: 'v1' }, 'voiceUnapprove'],
  ['feedback.drain_now', 'set', {}, 'siteDrainNow'],
  ['feedback.link_epic', 'set', { source: 'site', ...C, hostId: H, epicId: 'abc' }, 'siteLinkEpic'],
  ['feedback.link_epic', 'set', { source: 'customer', id: 'i1', epicId: 'abc' }, 'customerLinkEpic'],
  ['feedback.pull', 'set', {}, 'customerPull'],
  ['feedback.mark_seen', 'set', { ids: ['a'] }, 'customerMarkSeen'],
  ['feedback.refresh_status', 'set', {}, 'customerRefreshStatus'],
  ['video.rebuild', 'set', { ...C, entryId: E, script: '{}' }, 'videoRebuild', 'yes'],
  ['video.styles_delete', 'set', { ...C, id: E }, 'stylesDelete', 'yes'],
  ['voice.delete', 'set', { ...C, voiceId: 'v1' }, 'voiceDelete', 'yes'],
  ['feedback.remove', 'set', { ...C, hostId: H }, 'siteRemove', 'yes'],
];

for (const [op, kind, args, fn, quote] of CASES) {
  test(`${op} -> ${fn}`, async () => {
    const { call, calls } = setup();
    const res = await call(kind, op, args, quote);
    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ fn, nested: {} });
    expect(calls.map((c) => c[0])).toEqual([fn]);
    expect(JSON.stringify(res.body)).not.toContain('SECRET');
  });
}

test('humanQuote values', async () => {
  const { call } = setup();
  const res = await call('get', 'ops.list', {});
  const by = Object.fromEntries(res.body.result.map((r) => [r.name, r]));
  for (const n of ['video.rebuild', 'video.styles_delete', 'voice.delete', 'feedback.remove']) expect(by[n].humanQuote).toBe(true);
  for (const n of ['video.reviews', 'video.styles', 'video.script_switch', 'video.review_decide', 'video.review_retry',
    'video.styles_save', 'voice.approve', 'voice.unapprove', 'feedback.drain_now', 'feedback.link_epic', 'feedback.pull',
    'feedback.mark_seen', 'feedback.refresh_status']) expect(by[n].humanQuote).toBe(false);
  expect(by['video.script_switch_set']).toBeUndefined();
});

test.each(['video.styles_delete', 'voice.delete', 'feedback.remove'])('%s refused without a quote', async (op) => {
  const { call, calls } = setup();
  const res = await call('set', op, { ...C, id: E, voiceId: 'v1', hostId: H });
  expect([400, 403]).toContain(res.status);
  expect(calls).toEqual([]);
});

test('strict args: unknown key rejected', async () => {
  const { call } = setup();
  const res = await call('set', 'feedback.pull', { extra: 1 });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('invalid_args');
});
