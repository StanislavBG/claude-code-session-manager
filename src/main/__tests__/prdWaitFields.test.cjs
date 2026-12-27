/**
 * prdWaitFields.test.cjs — the PRD wait fields `waitsFor` and `waitUntil`:
 * createPrd writes them, prdParser reads them back, and remote.updatePrd sets,
 * replaces, clears and refuses them with the same rules as create.
 *
 * Run: timeout 120 npx vitest run src/main/__tests__/prdWaitFields.test.cjs
 */

'use strict';

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

let tmpHome;
let originalHome;
let scheduler;
let queueStore;
let config;
let prdCreate;
let prdParser;
let prdFrontmatter;
let cwd;
let prdsDir;
let file;

const WAITS_FOR = 'Apple: approve "Session \\ Manager" #2, it\'s with them';
const PREFLIGHT = 'test -f ready.txt';

/** Local YYYY-MM-DD, n days from today. */
function day(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

beforeAll(() => {
  originalHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-wait-home-'));
  process.env.HOME = tmpHome;
  scheduler = require('../scheduler.cjs');
  queueStore = require('../lib/scheduler/queueStore.cjs');
  config = require('../config.cjs');
  prdCreate = require('../lib/prd/prdCreate.cjs');
  prdParser = require('../scheduler/prdParser.cjs');
  prdFrontmatter = require('../lib/prd/prdFrontmatter.cjs');
  if (!scheduler.PRDS_DIR.startsWith(tmpHome)) {
    throw new Error(`refusing to run: PRDS_DIR (${scheduler.PRDS_DIR}) is not under the temp HOME (${tmpHome})`);
  }
});

afterAll(() => {
  process.env.HOME = originalHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-prd-wait-'));
  require('../../../tests/helpers/projectMarker.cjs').markProjectDir(cwd);
  const slugDir = path.join(tmpHome, '.claude', 'projects', `fake-${path.basename(cwd)}`);
  fs.mkdirSync(slugDir, { recursive: true });
  fs.writeFileSync(path.join(slugDir, 'transcript.jsonl'), JSON.stringify({ cwd }) + '\n');
  config.addAllowedRoot(cwd);
  const root = path.join(cwd, 'session-manager-operations', 'scheduler');
  prdsDir = path.join(root, 'epics', 'test-epic-1', 'prds');
  fs.mkdirSync(prdsDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'queue.json'), JSON.stringify({ jobs: [] }), 'utf8');
  queueStore.bustCwdCache();
  file = path.join(prdsDir, '4-widget.md');
});

afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

function writePrd(extra = '') {
  fs.writeFileSync(file, `---\ntitle: widget\ncwd: ${cwd}\nestimateMinutes: 10\ncreatedVia: scheduler-api\n${extra}---\n\n# Goal\nDo the thing.\n`, 'utf8');
}
const text = () => fs.readFileSync(file, 'utf8');
const update = (frontmatter) => scheduler.remote.updatePrd({ slug: '4-widget', cwd, frontmatter });
const readBack = async (p = file) => {
  const { preflight, waitsFor, waitUntil } = await prdParser.parsePrdRaw(p);
  return { preflight, waitsFor, waitUntil };
};

let allocations = 0;
function create(fields) {
  allocations = 0;
  const remote = {
    async allocateParallelGroup() { allocations++; return 700; },
    async readPrd() { return { ok: false }; },
    async writePrd(slug, body) {
      const p = path.join(cwd, `${slug}.md`);
      fs.writeFileSync(p, body);
      return { ok: true, path: p };
    },
    async listPrds() { return { prds: [], total: 0, limit: 0, offset: 0, hasMore: false }; },
  };
  return prdCreate.createPrd({
    title: 'T', slug: 'waiter', estimateMinutes: 10, goal: 'g', cwd,
    acceptanceCriteria: ['a'], implementationNotes: 'n', ...fields,
  }, remote);
}

test('createPrd writes both fields and both parsers read them back unchanged', async () => {
  const waitUntil = day(10);
  const r = await create({ preflight: PREFLIGHT, waitsFor: WAITS_FOR, waitUntil });
  expect(r.ok).toBe(true);
  const p = path.join(cwd, r.filename);
  expect(await readBack(p)).toEqual({ preflight: PREFLIGHT, waitsFor: WAITS_FOR, waitUntil });
  const raw = fs.readFileSync(p, 'utf8');
  expect(raw).toContain(`waitsFor: ${JSON.stringify(WAITS_FOR)}\n`);
  const { frontmatter, body } = prdFrontmatter.parsePrdFile(raw);
  expect(frontmatter).toMatchObject({ waitsFor: WAITS_FOR, waitUntil });
  expect(prdFrontmatter.parsePrdFile(prdFrontmatter.serializePrdFile(frontmatter, body)).frontmatter).toMatchObject({ waitsFor: WAITS_FOR, waitUntil });
});

test('createPrd without the fields, or with blank ones, writes no key', async () => {
  const r = await create({ waitsFor: ' ', waitUntil: '' });
  expect(r.ok).toBe(true);
  const p = path.join(cwd, r.filename);
  expect(fs.readFileSync(p, 'utf8')).not.toMatch(/^wait(sFor|Until):/m);
  expect(await readBack(p)).toEqual({ preflight: null, waitsFor: null, waitUntil: null });
});

describe('a repeated create', () => {
  // Through the admin route, so the answer is what the MCP server receives.
  async function repeat(fields) {
    let handler;
    prdCreate.registerAdminRoute({
      registerRoute(_method, route, fn) { if (route === '/admin/scheduler/create-prd') handler = fn; },
    }, { async allocateParallelGroup() { throw new Error('a repeat must not write'); } });
    let status;
    let out;
    await handler(Readable.from([Buffer.from(JSON.stringify({
      title: 'widget', slug: 'widget', goal: 'g', cwd, acceptanceCriteria: ['a'], implementationNotes: 'n',
      sourcePromptId: 'test-epic-1', ...fields,
    }))]), { writeHead(s) { status = s; }, end(b) { out = b; } });
    return { status, body: JSON.parse(out) };
  }

  test('answers with the fields the existing file holds, not the ones sent', async () => {
    writePrd(`preflight: "${PREFLIGHT}"\nwaitsFor: ${JSON.stringify(WAITS_FOR)}\nwaitUntil: ${day(5)}\n`);
    const { status, body } = await repeat({ preflight: 'test -f other.txt', waitsFor: 'x', waitUntil: day(9) });
    expect(status).toBe(200);
    expect(body).toMatchObject({ alreadyExisted: true, fileEcho: true, preflight: PREFLIGHT, waitsFor: WAITS_FOR, waitUntil: day(5) });
  });

  test('answers null for each field the existing file lacks', async () => {
    writePrd();
    const { body } = await repeat({ preflight: PREFLIGHT, waitsFor: 'x' });
    expect(body).toMatchObject({ alreadyExisted: true, fileEcho: true, preflight: null, waitsFor: null, waitUntil: null });
  });

  test('is a 409 when the existing file cannot be read', async () => {
    fs.mkdirSync(file); // reading a directory fails for every user
    const { status, body } = await repeat({ preflight: PREFLIGHT });
    expect(status).toBe(409);
    expect(body.error).toContain('already exists in this Epic as "4-widget.md"');
  });
});

test('create and update refuse the same bad values with the same error, writing nothing', async () => {
  const cases = [
    { waitsFor: 'a\nb' }, { waitsFor: 'x'.repeat(201) }, { waitsFor: 7 },
    { waitUntil: '2027-02-30' }, { waitUntil: day(-1) }, { waitUntil: day(181) },
  ];
  writePrd(`preflight: "${PREFLIGHT}"\n`);
  const before = text();
  for (const c of cases) {
    const made = await create({ preflight: PREFLIGHT, ...c });
    expect(made).toMatchObject({ ok: false, status: 400 });
    expect(allocations).toBe(0);
    expect(await update({ ...c, title: 'changed' })).toEqual({ ok: false, error: made.error });
    expect(text()).toBe(before);
  }
});

test('create and update refuse either field without a preflight', async () => {
  writePrd();
  const before = text();
  for (const c of [{ waitsFor: 'x' }, { waitUntil: day(3) }]) {
    const made = await create(c);
    expect(made).toMatchObject({ ok: false, status: 400 });
    expect(made.error).toMatch(/needs a preflight/);
    expect(await update(c)).toEqual({ ok: false, error: made.error });
  }
  expect(text()).toBe(before);
});

test('updatePrd sets, replaces and clears each field', async () => {
  writePrd(`preflight: "${PREFLIGHT}"\n`);
  expect((await update({ waitsFor: WAITS_FOR, waitUntil: day(5) })).ok).toBe(true);
  expect(await readBack()).toEqual({ preflight: PREFLIGHT, waitsFor: WAITS_FOR, waitUntil: day(5) });
  expect((await update({ waitsFor: 'DNS: "live"' })).ok).toBe(true);
  expect((await update({ waitUntil: day(180) })).ok).toBe(true);
  expect(await readBack()).toEqual({ preflight: PREFLIGHT, waitsFor: 'DNS: "live"', waitUntil: day(180) });
  expect((await update({ waitUntil: '' })).ok).toBe(true);
  expect(await readBack()).toEqual({ preflight: PREFLIGHT, waitsFor: 'DNS: "live"', waitUntil: null });
  expect((await update({ waitsFor: '' })).ok).toBe(true);
  expect(text()).not.toMatch(/^wait(sFor|Until):/m);
});

test('updatePrd takes the preflight and the wait fields in one patch', async () => {
  writePrd();
  expect((await update({ waitsFor: 'x', preflight: PREFLIGHT })).ok).toBe(true);
  expect(await readBack()).toEqual({ preflight: PREFLIGHT, waitsFor: 'x', waitUntil: null });
});

test('clearing the preflight drops both fields; setting one in the same patch is refused', async () => {
  const seed = `preflight: "${PREFLIGHT}"\nwaitsFor: "x"\nwaitUntil: ${day(5)}\n`;
  writePrd(seed);
  const before = text();
  expect((await update({ preflight: '', waitsFor: 'y' })).error).toMatch(/needs a preflight/);
  expect(text()).toBe(before);
  for (const blank of ['', '  ']) {
    writePrd(seed);
    expect((await update({ preflight: blank })).ok).toBe(true);
    expect(await readBack()).toEqual({ preflight: null, waitsFor: null, waitUntil: null });
    expect(text()).not.toMatch(/^wait(sFor|Until):/m);
  }
});

test('a stored past waitUntil is still read and survives an unrelated edit', async () => {
  writePrd(`preflight: "${PREFLIGHT}"\nwaitUntil: 2020-01-05\n`);
  expect((await update({ title: 'renamed' })).ok).toBe(true);
  expect((await readBack()).waitUntil).toBe('2020-01-05');
});

test('a hand-broken waitUntil reads as null', async () => {
  writePrd(`preflight: "${PREFLIGHT}"\nwaitUntil: 2027-02-30\n`);
  expect((await readBack()).waitUntil).toBeNull();
});
