/**
 * scriptedEntries.test.cjs — who counts as script-started and which duplicate
 * wins, over the REAL run ledger (tmp SM_SCHEDULER_HOME), real videoReview
 * reads and real Epic files in a temp project.
 *
 * Run: timeout 120 npx vitest run src/main/lib/project-pages/__tests__/scriptedEntries.test.cjs
 */
'use strict';

import { test, expect, describe, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const videoScriptPress = require('../videoScriptPress.cjs');
const { listScriptedEntries, scriptedEntryOf, winnerOf, findScriptedByRef, sameRefless } = require('../scriptedEntries.cjs');

const MACRO = 'builtin-demo-video';
const ROUTE = '/admin/project-home/videos/run';
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const deps = { now: () => NOW };
const at = (min) => new Date(NOW + min * 60000).toISOString();

let home;
let cwd;
let prevHome;

const ops = (...p) => path.join(cwd, 'session-manager-operations', ...p);
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

const scriptSource = (extra = {}) => ({
  producer: 'new-epic-ui', macroId: MACRO, startedBy: { kind: 'script', route: ROUTE, caller: { pipeline: 'blog' } }, ...extra,
});
const session = (id, source, extra = {}) => ({ id, cwd, status: 'active', source, createdAt: at(-60), ...extra });
const openEpic = (id, source) => write(ops('prompt-sessions', `${id}.json`), session(id, source));
const doneEpic = (id, source) => write(ops('prompt-sessions', `${id}.json`), {
  session: session(id, source), status: 'completed', archivedAt: at(0), events: [],
});
const activeIndex = (...list) => write(ops('prompt-sessions', 'active-index.json'), {
  sessions: Object.fromEntries(list.map((s) => [s.id, s])), events: {},
});

/** An entry folder; min = minutes from NOW its draft was saved. */
function entry(id, { min = -30, status = 'waiting', supersededBy, saved = false, kind = 'Blog post', target = 'posts/a.md', macroId = MACRO, slug = `slug-${id}` } = {}) {
  const dir = ops('project-pages', 'videos', id);
  const lines = [`Video kind: ${kind}`, ...(target ? [`Video target: ${target}`] : []), 'Video style: Auto'];
  write(path.join(dir, 'review', 'dispatch.json'), {
    entryId: id, macroId, epicId: `epic-${id}`, slug, stage: 'review', inputValues: {},
    extraInstructions: lines.join('\n'), dispatchedAt: at(min - 5),
  });
  if (status !== 'building') write(path.join(dir, 'review', 'material.json'), { entryId: id, text: 't', images: [], savedAt: at(min) });
  const decision = { approved: 'approve', 'changes-requested': 'changes', superseded: 'superseded', cancelled: 'cancel' }[status];
  if (decision) write(path.join(dir, 'review', 'decision.json'), { entryId: id, decision, supersededBy, decidedAt: at(min + 1) });
  if (saved) {
    write(path.join(dir, 'index.html'), '<p>v</p>');
    write(path.join(dir, 'meta.json'), {});
  }
}
/** Script-started by its Epic only (no run record). */
function scripted(id, opts = {}) {
  entry(id, opts);
  openEpic(`epic-${id}`, scriptSource(opts.ref ? { externalRef: opts.ref } : {}));
}
const record = (id, extra = {}) => videoScriptPress.recordScriptRun(cwd, {
  entryId: id, epicId: `epic-${id}`, slug: `run-${id}`, kind: 'Blog post', at: at(-40), ...extra,
});
const winnerId = async (id) => (await winnerOf(cwd, await scriptedEntryOf(cwd, id, deps), deps))?.entryId ?? null;
const refId = async (ref) => (await findScriptedByRef(cwd, ref, deps))?.entry?.entryId ?? null;

beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'scripted-entries-'));
  process.env.SM_SCHEDULER_HOME = home;
  videoScriptPress._resetForTests();
  cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd);
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  videoScriptPress._resetForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('scriptedEntryOf', () => {
  test('a recorded entry: slug, ref and caller from the record, kind and target from the dispatch', async () => {
    entry('vid-a', { kind: 'Feature' });
    record('vid-a', { externalRef: 'post:a', caller: { runId: 'r1' } });
    expect(await scriptedEntryOf(cwd, 'vid-a', deps)).toEqual({
      entryId: 'vid-a', epicId: 'epic-vid-a', slug: 'run-vid-a', externalRef: 'post:a', caller: { runId: 'r1' },
      kind: 'Feature', target: 'posts/a.md', status: 'waiting', savedAt: at(-30), recorded: true,
      dispatch: expect.objectContaining({ slug: 'slug-vid-a' }),
    });
  });

  test('without a record: counted from the Epic source, slug from the dispatch or null', async () => {
    scripted('vid-a', { ref: 'post:a' });
    scripted('vid-b', { slug: '' });
    expect(await scriptedEntryOf(cwd, 'vid-a', deps)).toMatchObject({
      recorded: false, slug: 'slug-vid-a', externalRef: 'post:a', caller: { pipeline: 'blog' }, epicId: 'epic-vid-a',
    });
    const b = await scriptedEntryOf(cwd, 'vid-b', deps);
    expect(b.slug).toBeNull();
    expect(b).not.toHaveProperty('externalRef');
  });

  test('reads the source from the active index first, then a completed Epic file', async () => {
    entry('vid-index');
    activeIndex(session('epic-vid-index', scriptSource({ externalRef: 'from-index' })));
    openEpic('epic-vid-index', scriptSource({ externalRef: 'from-file' }));
    entry('vid-done');
    doneEpic('epic-vid-done', scriptSource({ externalRef: 'from-done' }));
    expect((await scriptedEntryOf(cwd, 'vid-index', deps)).externalRef).toBe('from-index');
    expect((await scriptedEntryOf(cwd, 'vid-done', deps)).externalRef).toBe('from-done');
  });

  test.each([
    ['a person', { producer: 'new-epic-ui', macroId: MACRO }],
    ['a paired service', scriptSource({ startedBy: { kind: 'service', serviceId: 's', name: 'n' } })],
    ['another script route', scriptSource({ startedBy: { kind: 'script', route: '/admin/macros/run' } })],
    ['another macro', scriptSource({ macroId: 'user-x' })],
  ])('null for an entry started by %s', async (_n, source) => {
    entry('vid-a');
    openEpic('epic-vid-a', source);
    expect(await scriptedEntryOf(cwd, 'vid-a', deps)).toBeNull();
  });

  test('null for a non Demo Video dispatch, a missing or corrupt Epic file, and an unknown id', async () => {
    scripted('vid-other', { macroId: 'user-x' });
    entry('vid-missing');
    entry('vid-corrupt');
    write(ops('prompt-sessions', 'epic-vid-corrupt.json'), '{ "id": ');
    scripted('vid-ok');
    for (const id of ['vid-other', 'vid-missing', 'vid-corrupt', 'vid-nope']) {
      expect(await scriptedEntryOf(cwd, id, deps)).toBeNull();
    }
    expect((await listScriptedEntries(cwd, deps)).map((e) => e.entryId)).toEqual(['vid-ok']);
  });

  test('a run record with no entry folder', async () => {
    record('vid-gone', { externalRef: 'post:a', caller: { step: 's' } });
    expect(await scriptedEntryOf(cwd, 'vid-gone', deps)).toEqual({
      entryId: 'vid-gone', epicId: 'epic-vid-gone', slug: 'run-vid-gone', kind: 'Blog post', target: null,
      externalRef: 'post:a', caller: { step: 's' }, recorded: true, status: null, savedAt: null, dispatch: null,
    });
  });
});

test('an entry rebuilt in a fresh session keeps its recorded externalRef and its group', async () => {
  entry('vid-a', { status: 'approved' });
  openEpic('epic-vid-a', scriptSource({ externalRef: 'rebuild:vid-a' }));
  record('vid-a', { externalRef: 'post:a' });
  scripted('vid-b', { ref: 'post:a', min: -1 });
  expect((await scriptedEntryOf(cwd, 'vid-a', deps)).externalRef).toBe('post:a');
  expect(await winnerId('vid-b')).toBe('vid-a');
  expect(await refId('post:a')).toBe('vid-a');
  expect(await findScriptedByRef(cwd, 'rebuild:vid-a', deps)).toBeNull();
});

describe('winnerOf', () => {
  test('same ref: a saved or approved entry beats a newer recorded waiting one', async () => {
    scripted('vid-saved', { ref: 'r', min: -50, saved: true });
    entry('vid-wait', { min: -1 });
    record('vid-wait', { externalRef: 'r' });
    expect(await winnerId('vid-wait')).toBe('vid-saved');
    scripted('vid-appr', { ref: 'r', min: -20, status: 'approved' });
    expect(await winnerId('vid-wait')).toBe('vid-appr');
  });

  test('index.html without meta.json is not saved', async () => {
    scripted('vid-half', { ref: 'r', min: -50 });
    write(ops('project-pages', 'videos', 'vid-half', 'index.html'), 'x');
    scripted('vid-new', { ref: 'r', min: -1 });
    expect(await winnerId('vid-half')).toBe('vid-new');
  });

  test('same ref, all waiting: recorded first, then the newest', async () => {
    scripted('vid-old', { ref: 'r', min: -30 });
    scripted('vid-new', { ref: 'r', min: -10 });
    expect(await winnerId('vid-old')).toBe('vid-new');
    entry('vid-rec', { min: -50 });
    record('vid-rec', { externalRef: 'r' });
    expect(await winnerId('vid-new')).toBe('vid-rec');
  });

  test('building, changes-requested, superseded and folderless entries never win', async () => {
    scripted('vid-build', { ref: 'r', min: -1, status: 'building' });
    scripted('vid-chg', { ref: 'r', min: -2, status: 'changes-requested' });
    scripted('vid-sup', { ref: 'r', min: -3, status: 'superseded', supersededBy: 'vid-wait' });
    record('vid-gone', { externalRef: 'r' });
    expect(await winnerId('vid-gone')).toBeNull();
    scripted('vid-wait', { ref: 'r', min: -40 });
    expect(await winnerId('vid-gone')).toBe('vid-wait');
  });

  test('no ref: groups only waiting no-ref entries of the same kind and target', async () => {
    scripted('vid-a', { min: -30 });
    scripted('vid-b', { min: -20 });
    scripted('vid-target', { min: -5, target: 'posts/b.md' });
    scripted('vid-kind', { min: -4, kind: 'TikTok' });
    scripted('vid-ref', { min: -3, ref: 'r' });
    scripted('vid-saved', { min: -2, saved: true, status: 'approved' });
    entry('vid-person', { min: -1 });
    openEpic('epic-vid-person', { producer: 'new-epic-ui', macroId: MACRO });
    expect(await winnerId('vid-a')).toBe('vid-b');
    expect(await winnerId('vid-target')).toBe('vid-target');
    expect(await winnerId('vid-saved')).toBe('vid-saved');
    expect(await winnerOf(cwd, { entryId: 'vid-person' }, deps)).toBeNull();
  });
});

test('sameRefless: kind, target and press lines, without the lines an approval adds', () => {
  const e = (extraInstructions, over = {}) => ({ kind: 'Blog post', target: 'a.md', dispatch: { extraInstructions }, ...over });
  const base = e('Video kind: Blog post\nFocus: speed');
  expect(sameRefless(base, e(' Video kind: Blog post \r\n\nFocus: speed\nreplace entry: vid-x\nApproved script: a/script.json'))).toBe(true);
  expect(sameRefless(base, e('Video kind: Blog post\nFocus: price'))).toBe(false);
  expect(sameRefless(base, e('Video kind: Blog post'))).toBe(false);
  expect(sameRefless(base, { ...base, target: 'b.md' })).toBe(false);
  expect(sameRefless(base, { ...base, kind: 'TikTok' })).toBe(false);
  expect(sameRefless({ ...base, kind: null }, { ...base, kind: null })).toBe(false);
  expect(sameRefless(e(undefined), e('', { dispatch: null }))).toBe(true);
});

describe('findScriptedByRef', () => {
  test('the winner, else the newest member that is not superseded', async () => {
    scripted('vid-old', { ref: 'r', min: -30, status: 'changes-requested' });
    scripted('vid-new', { ref: 'r', min: -10, status: 'building' });
    scripted('vid-sup', { ref: 'r', min: -1, status: 'superseded', supersededBy: 'vid-old' });
    record('vid-gone', { externalRef: 'r', at: at(0) });
    expect(await refId('r')).toBe('vid-new');
    scripted('vid-wait', { ref: 'r', min: -40 });
    expect(await refId('r')).toBe('vid-wait');
    expect(await findScriptedByRef(cwd, 'nope', deps)).toBeNull();
    expect(await findScriptedByRef(cwd, undefined, deps)).toBeNull();
  });

  test('a superseded hit resolves to its supersededBy entry, through a chain; a loop gives null', async () => {
    scripted('vid-a', { ref: 'r', status: 'superseded', supersededBy: 'vid-b' });
    scripted('vid-b', { ref: 'r2', status: 'superseded', supersededBy: 'vid-c' });
    scripted('vid-c');
    expect(await refId('r')).toBe('vid-c');
    scripted('vid-x', { ref: 'loop', status: 'superseded', supersededBy: 'vid-y' });
    scripted('vid-y', { ref: 'loop', status: 'superseded', supersededBy: 'vid-x' });
    expect(await findScriptedByRef(cwd, 'loop', deps)).toBeNull();
  });

  test('a cancelled entry is still the hit for its ref, its superseded duplicate resolves to it, and it never wins', async () => {
    scripted('vid-cancel', { ref: 'r', min: -30, status: 'cancelled' });
    expect((await findScriptedByRef(cwd, 'r', deps)).entry).toMatchObject({ entryId: 'vid-cancel', status: 'cancelled' });
    scripted('vid-dup', { ref: 'r', min: -10, status: 'superseded', supersededBy: 'vid-cancel' });
    expect(await refId('r')).toBe('vid-cancel');
    expect(await winnerId('vid-dup')).toBeNull();
  });

  test('a run record with no folder is found', async () => {
    record('vid-gone', { externalRef: 'r' });
    expect((await findScriptedByRef(cwd, 'r', deps)).entry).toMatchObject({ entryId: 'vid-gone', status: null, recorded: true });
  });

  test('pendingEpicId: a script Epic under 15 minutes old with no entry yet', async () => {
    const src = scriptSource({ externalRef: 'r' });
    const idx = (extra, source = src) => activeIndex(session('epic-vid-p', source, { createdAt: at(-14), ...extra }));
    idx({});
    expect(await findScriptedByRef(cwd, 'r', deps)).toEqual({ pendingEpicId: 'epic-vid-p' });
    idx({ createdAt: at(-15) });
    expect(await findScriptedByRef(cwd, 'r', deps)).toBeNull();
    idx({ createdAt: undefined });
    expect(await findScriptedByRef(cwd, 'r', deps)).toBeNull();
    idx({ status: 'completed' });
    expect(await findScriptedByRef(cwd, 'r', deps)).toBeNull();
    idx({}, { producer: 'new-epic-ui', macroId: MACRO, externalRef: 'r' });
    expect(await findScriptedByRef(cwd, 'r', deps)).toBeNull();
    idx({});
    entry('vid-p', { status: 'building' });
    expect(await refId('r')).toBe('vid-p');
  });
});

test('reading writes no file', async () => {
  scripted('vid-a', { ref: 'r' });
  record('vid-gone', { externalRef: 'r' });
  const snap = () => fs.readdirSync(home, { recursive: true }).sort()
    .map((f) => [f, fs.statSync(path.join(home, f)).mtimeMs]);
  const before = snap();
  await winnerId('vid-a');
  await findScriptedByRef(cwd, 'r', deps);
  expect(snap()).toEqual(before);
});
