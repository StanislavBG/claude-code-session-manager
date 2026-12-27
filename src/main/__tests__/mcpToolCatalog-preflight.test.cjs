/**
 * mcpToolCatalog-preflight.test.cjs — create, batch create and update tool
 * descriptions explain `preflight` (PRD preflight-api-schemas), and the same
 * three tools take `waitsFor` / `waitUntil`: schemas, the create warning when a
 * held PRD does not say what it waits for, and the refusal for an older app.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handleCallTool, TOOLS } = require('../../../scripts/scheduler-mcp-server.cjs');
const catalog = require('../lib/mcpToolCatalog.cjs');

const list = Array.isArray(catalog) ? catalog : (catalog.MCP_TOOL_CATALOG || catalog.CATALOG || catalog.TOOLS || Object.values(catalog).find(Array.isArray));

describe.each(['scheduler_create_prd', 'scheduler_create_prds', 'scheduler_update_prd'])('%s describes preflight', (name) => {
  const entry = list.find((e) => e.name === name);
  const text = entry.purpose;
  it('names the field as optional, read-only, shell-free, gate syntax', () => {
    expect(text).toContain('`preflight` (optional');
    expect(text).toContain('read-only, shell-free command in gate syntax');
  });
  it('states the 60 s cap, exit 0 and the backoff hold', () => {
    expect(text).toContain('at most 60 s');
    expect(text).toContain('must exit 0 before the PRD runs');
    expect(text).toContain('holds the PRD and re-checks it on a backoff while it fails');
  });
});

const schemaOf = (name) => TOOLS.find((t) => t.name === name).inputSchema.properties;
const FIELD_SCHEMAS = [
  ['scheduler_create_prd', () => schemaOf('scheduler_create_prd')],
  ['scheduler_create_prds', () => schemaOf('scheduler_create_prds').prds.items.properties],
  ['scheduler_update_prd', () => schemaOf('scheduler_update_prd').frontmatter.properties],
];

describe.each(FIELD_SCHEMAS)('%s takes the wait fields', (name, props) => {
  it('waitsFor and waitUntil are strings with the default and the limit spelled out', () => {
    const { waitsFor, waitUntil } = props();
    expect(waitsFor).toMatchObject({ type: 'string', maxLength: 200 });
    expect(waitUntil.type).toBe('string');
    expect(waitUntil.description).toContain('YYYY-MM-DD');
    for (const field of [waitsFor, waitUntil]) {
      expect(field.description).toContain('30 days');
      expect(field.description).toContain('180 days');
    }
  });
});

describe('wait fields at call time', () => {
  const ENV_KEYS = ['SM_ADMIN_TOKEN_PATH', 'SM_SCHEDULER_JOB_SLUG', 'SM_SCHEDULER_JOB_MAY_QUEUE', 'SM_CHAT_SESSION_ID', 'SM_PROJECT_ROOT'];
  const saved = {};
  let dir;
  let requests;
  let reply;

  const setApp = (extra) => fs.writeFileSync(process.env.SM_ADMIN_TOKEN_PATH, JSON.stringify({ port: 4321, token: 'tok', ...extra }));
  // Answers like the app: one row per PRD, echoing the fields it wrote.
  const row = (p, i) => ({
    slug: p.slug, nn: 900 + i, filename: `${900 + i}-${p.slug}.md`, mission: false,
    preflight: p.preflight ?? null, waitsFor: p.waitsFor ?? null, waitUntil: p.waitUntil ?? null, warnings: [],
  });
  const appReply = (b) => (b.prds ? { ok: true, prds: b.prds.map(row) } : { ok: true, ...row(b, 0) });

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2027, 0, 10, 12), toFake: ['Date'] });
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mcp-wait-'));
    process.env.SM_ADMIN_TOKEN_PATH = path.join(dir, 'admin-api.json');
    setApp({ appVersion: '0.166.0' });
    requests = [];
    reply = appReply;
    vi.stubGlobal('fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      return { status: 200, json: async () => reply(body) };
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = (name, args) => handleCallTool({ params: { name, arguments: args } });
  const textOf = (r) => r.content[0].text;
  const HELD = { preflight: 'test -f a.txt' };
  const WAIT = { ...HELD, waitsFor: 'the 0.166.0 release', waitUntil: '2027-02-01' };
  const prd = (extra = {}) => ({
    title: 'T', slug: 'held', goal: 'g', acceptanceCriteria: ['a'], implementationNotes: 'n', gate: ['none'], files: ['a.txt'], ...extra,
  });
  const update = (frontmatter) => call('scheduler_update_prd', { slug: '900-held', frontmatter });
  // In the batch the PRD is entry 1, after a plain one.
  const CREATES = [
    ['scheduler_create_prd', (extra) => call('scheduler_create_prd', prd(extra))],
    ['scheduler_create_prds', (extra) => call('scheduler_create_prds', { prds: [prd({ slug: 'plain' }), prd(extra)] })],
  ];

  describe.each(CREATES)('%s', (name, create) => {
    it('passes both fields to the app without a warning', async () => {
      const r = await create(WAIT);
      expect(r.isError).toBeUndefined();
      expect(requests[0].prds?.[1] ?? requests[0]).toMatchObject(WAIT);
      expect(textOf(r)).not.toContain('Warnings:');
    });

    it('warns about a preflight without waitsFor, naming the default last date, and still writes', async () => {
      const r = await create(HELD);
      expect(r.isError).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(textOf(r)).toMatch(/Warnings:\n- .*no waitsFor.*2027-02-09/);
    });

    it('names the given waitUntil instead of the default, and keeps the app\'s own warnings', async () => {
      reply = (b) => {
        const res = appReply(b);
        (res.prds?.[1] ?? res).warnings = ['app says hi'];
        return res;
      };
      const text = textOf(await create({ ...HELD, waitUntil: '2027-03-01' }));
      expect(text).toContain('app says hi');
      expect(text).toMatch(/no waitsFor.*2027-03-01/);
      expect(text).not.toContain('2027-02-09');
    });

    it('does not warn when there is no preflight', async () => {
      expect(textOf(await create({}))).not.toContain('Warnings:');
    });

    it.each([
      [{ ...HELD, waitUntil: '2027-01-09' }, 'in the past'],
      [{ ...HELD, waitUntil: '2027-12-31' }, '180 days'],
      [{ ...HELD, waitsFor: 'two\nlines' }, 'one line'],
      [{ waitsFor: 'x' }, 'needs a preflight'],
    ])('refuses %j before any request', async (extra, message) => {
      const r = await create(extra);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(message);
      expect(requests).toEqual([]);
    });

    it.each(['0.165.0', undefined])('refuses before any request when the app is %s', async (appVersion) => {
      setApp({ appVersion });
      const r = await create(WAIT);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('nothing was written');
      expect(textOf(r)).toContain('predates waitsFor and waitUntil (needs v0.166.0 or later)');
      expect(textOf(r)).toContain(appVersion ? `v${appVersion}` : 'version not reported');
      expect(requests).toEqual([]);
    });

    it('an older app still takes a preflight on its own', async () => {
      setApp({ appVersion: '0.165.0' });
      expect((await create(HELD)).isError).toBeUndefined();
    });

    it('reports an app that wrote the PRD without the fields', async () => {
      reply = (b) => {
        const res = appReply(b);
        for (const p of res.prds ?? [res]) { delete p.waitsFor; delete p.waitUntil; }
        return res;
      };
      const r = await create(WAIT);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/90\d-held/);
      expect(textOf(r)).toContain('WITHOUT its waitsFor and waitUntil');
      expect(textOf(r)).not.toContain('900-plain');
    });
  });

  describe('a repeated scheduler_create_prd', () => {
    // The app found the PRD already there and echoes what that file holds.
    const repeat = (held, asked) => {
      reply = () => ({ ok: true, alreadyExisted: true, fileEcho: true, ...row({ slug: 'held', ...held }, 0) });
      return call('scheduler_create_prd', prd(asked));
    };

    it.each([[WAIT], [HELD], [{}]])('is a normal success when the file holds the same %j', async (fields) => {
      const r = await repeat(fields, fields);
      expect(r.isError).toBeUndefined();
      expect(textOf(r)).toContain('PRD file written');
      expect(textOf(r)).not.toContain('differs');
    });

    it.each([
      ['another preflight', { ...WAIT, preflight: 'test -f b.txt' }, WAIT, 'preflight'],
      ['no preflight', {}, HELD, 'preflight'],
      ['a preflight that was not asked for', HELD, {}, 'preflight'],
      ['another waitsFor', { ...WAIT, waitsFor: 'a reply' }, WAIT, 'waitsFor'],
      ['no waitUntil', { ...WAIT, waitUntil: null }, WAIT, 'waitUntil'],
      ['nothing', {}, WAIT, 'preflight, waitsFor, waitUntil'],
    ])('names the field when the file holds %s', async (_what, held, asked, fields) => {
      const r = await repeat(held, asked);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('900-held.md');
      expect(textOf(r)).toContain(`differs from this call in: ${fields}.`);
      expect(textOf(r)).toContain('scheduler_update_prd');
      expect(textOf(r)).not.toContain('WITHOUT');
    });

    it.each([[WAIT], [HELD], [{}]])('is a success with a note when an older app does not say what the file holds (%j)', async (asked) => {
      reply = () => ({ ok: true, alreadyExisted: true, ...row({ slug: 'held' }, 0) });
      const r = await call('scheduler_create_prd', prd(asked));
      expect(r.isError).toBeUndefined();
      expect(textOf(r)).toContain('Check the PRD');
      expect(textOf(r)).not.toContain('WITHOUT');
    });
  });

  describe('scheduler_create_prd with a mission brief', () => {
    const mission = { outcome: 'A good poster.', qualities: [{ id: 'shape', name: 'Shape', guide: 'Good shape.', pass: 7 }] };
    const answer = (extra) => {
      setApp({ appVersion: '0.166.0', features: ['mission-loop'] });
      reply = (b) => ({ ...appReply(b), ...extra });
      return call('scheduler_create_prd', prd({ mission }));
    };

    it.each([[true], [false]])('says nothing was written when the existing PRD has no mission loop (fileEcho %s)', async (fileEcho) => {
      const r = await answer({ alreadyExisted: true, fileEcho, mission: false });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('nothing was written');
      expect(textOf(r)).toContain('a PRD with this slug already exists without a mission loop (900-held.md)');
      expect(textOf(r)).toContain('Use another slug, or cancel the existing PRD first (scheduler_cancel_job, then scheduler_dismiss_cancelled');
      expect(textOf(r)).not.toContain('the app wrote');
      expect(textOf(r)).not.toContain('scheduler_update_prd');
    });

    it('keeps the error for a first write that lost its mission loop', async () => {
      const r = await answer({ mission: false });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('scheduler_create_prd: the app wrote 900-held.md WITHOUT its mission loop, so it will run as an ordinary job. '
        + 'Cancel that PRD now with scheduler_cancel_job.');
    });

    it('is a normal success when the existing PRD has a mission loop', async () => {
      const r = await answer({ alreadyExisted: true, fileEcho: true, mission: true });
      expect(r.isError).toBeUndefined();
      expect(textOf(r)).toContain('PRD file written');
    });
  });

  describe('scheduler_update_prd', () => {
    it('passes the fields on, and a blank value to clear one', async () => {
      expect((await update({ waitsFor: 'a reply', waitUntil: '' })).isError).toBeUndefined();
      expect(requests[0].frontmatter).toEqual({ waitsFor: 'a reply', waitUntil: '' });
    });

    it('refuses a bad date before any request', async () => {
      const r = await update({ waitUntil: '2027-02-30' });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('real date');
      expect(requests).toEqual([]);
    });

    it.each([{ waitsFor: 'a reply' }, { waitUntil: '' }])('refuses %j when the app is too old', async (patch) => {
      setApp({ appVersion: '0.165.0' });
      const r = await update(patch);
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('needs v0.166.0 or later');
      expect(requests).toEqual([]);
    });

    it('leaves other edits alone on an older app', async () => {
      setApp({ appVersion: '0.140.0' });
      expect((await update({ title: 'New' })).isError).toBeUndefined();
      expect(requests).toHaveLength(1);
    });
  });
});
