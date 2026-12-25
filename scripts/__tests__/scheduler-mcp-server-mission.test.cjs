/**
 * scheduler-mcp-server-mission.test.cjs — the `mission` field on
 * scheduler_create_prd and scheduler_create_prds. This server may be newer than
 * the running app, so a mission is sent only to an app whose admin-api.json
 * lists the 'mission-loop' feature, and the app's echo is checked afterwards.
 *
 * Run: timeout 120 npx vitest run scripts/__tests__/scheduler-mcp-server-mission.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, describe, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handleCallTool, TOOLS } = require('../scheduler-mcp-server.cjs');

const ENV_KEYS = ['SM_ADMIN_TOKEN_PATH', 'SM_SCHEDULER_JOB_SLUG', 'SM_SCHEDULER_JOB_MAY_QUEUE', 'SM_CHAT_SESSION_ID', 'SM_PROJECT_ROOT'];
const saved = {};
let dir;
let requests;
let reply;

const writeAdminConfig = (extra) => fs.writeFileSync(
  process.env.SM_ADMIN_TOKEN_PATH, JSON.stringify({ port: 4321, token: 'tok', appVersion: '99.0.0', ...extra }),
);

// Answers like the app: one row per PRD, echoing whether it carries a mission.
const row = (p, i) => ({ slug: p.slug, nn: 900 + i, filename: `${900 + i}-${p.slug}.md`, preflight: p.preflight ?? null, mission: Boolean(p.mission) });
const appReply = (body) => (body.prds ? { ok: true, prds: body.prds.map(row) } : { ok: true, ...row(body, 0) });

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mcp-mission-'));
  process.env.SM_ADMIN_TOKEN_PATH = path.join(dir, 'admin-api.json');
  writeAdminConfig({ features: ['mission-loop'] });
  requests = [];
  reply = appReply;
  vi.stubGlobal('fetch', async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ path: new URL(url).pathname, body });
    return { status: 200, json: async () => reply(body) };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const BRIEF = { outcome: 'A calm landing page', qualities: [{ id: 'calm', name: 'Calm', guide: 'Nothing shouts', pass: 7 }] };
const prd = (slug, extra = {}) => ({
  title: `T ${slug}`, slug, goal: 'g', acceptanceCriteria: ['a'], implementationNotes: 'n', gate: ['none'], files: ['a.txt'], ...extra,
});
const call = (name, args) => handleCallTool({ params: { name, arguments: args } });
const textOf = (r) => r.content[0].text;

// The same PRD through either tool; in the batch it is entry 1 after a plain one.
const WAYS = [
  ['scheduler_create_prd', (p) => call('scheduler_create_prd', p)],
  ['scheduler_create_prds', (p) => call('scheduler_create_prds', { prds: [prd('plain'), p] })],
];

describe.each(WAYS)('%s', (name, create) => {
  test('a new app gets the brief as given', async () => {
    const r = await create(prd('look', { mission: BRIEF }));
    expect(r.isError).toBeUndefined();
    expect(requests).toHaveLength(1);
    const { body } = requests[0];
    expect((body.prds ? body.prds[1] : body).mission).toEqual(BRIEF);
  });

  test.each([[undefined], [[]], [['other']], ['mission-loop']])('an app with features %j is refused before any request', async (features) => {
    writeAdminConfig({ features });
    const r = await create(prd('look', { mission: BRIEF }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/mission loop/);
    expect(textOf(r)).toMatch(/Restart Session Manager into a newer build/);
    expect(textOf(r)).toMatch(/nothing was written/);
    expect(requests).toEqual([]);
  });

  test.each([['missing', null], ['unreadable', '{nope']])('a %s admin-api.json says the app is not running', async (_label, raw) => {
    fs.rmSync(process.env.SM_ADMIN_TOKEN_PATH);
    if (raw !== null) fs.writeFileSync(process.env.SM_ADMIN_TOKEN_PATH, raw);
    const r = await create(prd('look', { mission: BRIEF }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/not running/);
    expect(textOf(r)).toMatch(/mission loop/);
    expect(textOf(r)).not.toMatch(/newer build/);
    expect(requests).toEqual([]);
  });

  test.each([[{ ...BRIEF, outcome: '' }, 'outcome'], [{ ...BRIEF, qualities: [] }, 'qualities'], [null, 'brief']])('a bad brief is refused before any request (%#)', async (mission, field) => {
    const r = await create(prd('look', { mission }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('mission loop');
    expect(textOf(r)).toContain(`${field}:`);
    expect(requests).toEqual([]);
  });

  test.each([[false], [undefined]])('an echo of mission: %s is an error naming the PRD to cancel', async (echo) => {
    reply = (body) => {
      const out = appReply(body);
      for (const p of out.prds ?? [out]) p.mission = echo;
      return out;
    };
    const r = await create(prd('look', { mission: BRIEF }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/90[01]-look/);
    expect(textOf(r)).toMatch(/[Cc]ancel/);
    expect(textOf(r)).toContain('mission loop');
    expect(textOf(r)).not.toContain('900-plain');
  });

  test('without a mission the request is unchanged and any app is accepted', async () => {
    writeAdminConfig({ features: undefined });
    reply = (body) => {
      const out = appReply(body);
      for (const p of out.prds ?? [out]) delete p.mission;
      return out;
    };
    const p = prd('look');
    const r = await create(p);
    expect(r.isError).toBeUndefined();
    expect(requests).toEqual([name === 'scheduler_create_prd'
      ? { path: '/admin/scheduler/create-prd', body: p }
      : { path: '/admin/scheduler/create-prds', body: { prds: [prd('plain'), p] } }]);
  });

  test("the app's own refusal is passed on, not reported as a lost mission", async () => {
    reply = () => ({ ok: false, error: 'references not found' });
    const r = await create(prd('look', { mission: BRIEF }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('references not found');
    expect(textOf(r)).not.toMatch(/ancel/);
  });
});

test('a batch names every bad entry, whichever field is bad', async () => {
  const r = await call('scheduler_create_prds', {
    prds: [prd('bad-mission', { mission: {} }), prd('fine', { mission: BRIEF }), prd('bad-preflight', { preflight: 'echo hi | tee x' })],
  });
  expect(r.isError).toBe(true);
  expect(textOf(r)).toContain('[0] bad-mission');
  expect(textOf(r)).toContain('[2] bad-preflight');
  expect(textOf(r)).not.toContain('[1]');
  expect(requests).toEqual([]);
});

test('a batch that lost both a mission and a preflight reports both', async () => {
  reply = (body) => ({ ok: true, prds: body.prds.map((p, i) => ({ ...row(p, i), mission: false, preflight: null })) });
  const r = await call('scheduler_create_prds', { prds: [prd('look', { mission: BRIEF }), prd('held', { preflight: 'test -f a.txt' })] });
  expect(r.isError).toBe(true);
  expect(textOf(r)).toContain('900-look');
  expect(textOf(r)).toContain('901-held');
});

test('both tools describe the mission field as a mission loop, apart from the agentType mission', () => {
  const props = (n) => TOOLS.find((t) => t.name === n).inputSchema.properties;
  for (const { mission } of [props('scheduler_create_prd'), props('scheduler_create_prds').prds.items.properties]) {
    expect(mission.description).toContain('mission loop');
    expect(mission.description).toMatch(/not the agentType mission/i);
    expect(mission.description).toMatch(/look at/);
    expect(mission.description).toMatch(/craft.*up to 3/);
    expect(mission.description).toContain('.claude/craft/<id>.md');
    expect(mission.description).toContain('game-3d-assets');
    expect(mission.properties.craft.maxItems).toBe(3);
    expect(mission.required).toEqual(['outcome', 'qualities']);
    expect(Object.keys(mission.properties).sort()).toEqual(['craft', 'limits', 'maxRounds', 'noGainRounds', 'outcome', 'qualities', 'references', 'tools']);
    for (const p of Object.values(mission.properties)) expect(p.description).toBeTruthy();
  }
});
