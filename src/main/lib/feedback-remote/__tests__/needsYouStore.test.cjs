/**
 * needsYouStore.test.cjs — machine-level store of outside apps' "Needs you" items.
 *
 * Run: timeout 180 npx vitest run src/main/lib/feedback-remote/__tests__/needsYouStore.test.cjs
 */

'use strict';

import { test, expect, beforeEach, afterEach, vi } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmp;
let prevHome;
let store;
let paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'needs-you-'));
  prevHome = process.env.SM_SCHEDULER_HOME;
  process.env.SM_SCHEDULER_HOME = tmp;
  paths = require('../../scheduler/schedulerPaths.cjs');
  store = require('../needsYouStore.cjs');
});

afterEach(() => {
  vi.useRealTimers();
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const base = (over = {}) => ({ app: 'portfolio', id: 'q-1', title: 'Pick a plan', ...over });
const readFile = () => JSON.parse(fs.readFileSync(paths.needsYouPath(), 'utf8'));

test('needsYouPath sits in schedulerHome', () => {
  expect(paths.needsYouPath()).toBe(path.join(tmp, 'needs-you.json'));
});

test('lib-layout lists needsYouStore under feedback-remote', () => {
  const layout = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../../../scripts/lib-layout.json'), 'utf8'));
  expect(layout.needsYouStore).toBe('feedback-remote');
});

test('missing file reads as empty', async () => {
  expect(await store.listNeedsYou({})).toEqual([]);
});

test('corrupt file reads as empty and is set aside on next write', async () => {
  fs.writeFileSync(paths.needsYouPath(), '{not json');
  expect(await store.listNeedsYou({})).toEqual([]);
  fs.writeFileSync(paths.needsYouPath(), '[1,2]');
  expect(await store.listNeedsYou({})).toEqual([]);
  const { created } = await store.postNeedsYou(base());
  expect(created).toBe(true);
  expect(fs.readdirSync(tmp).some((f) => f.startsWith('needs-you.json.corrupt-'))).toBe(true);
  expect(readFile().items).toHaveLength(1);
});

test('invalid stored entries are dropped on read', async () => {
  fs.writeFileSync(paths.needsYouPath(), JSON.stringify({ version: 1, items: [{ app: 'x' }] }));
  expect(await store.listNeedsYou({})).toEqual([]);
});

test('post creates an open item with the full on-disk shape', async () => {
  const { item, created } = await store.postNeedsYou(base({
    why: 'Budget', link: 'https://example.com/q/1', options: ['A', 'B'], externalRef: 'ext:1',
  }));
  expect(created).toBe(true);
  expect(item).toMatchObject({
    app: 'portfolio', id: 'q-1', title: 'Pick a plan', why: 'Budget', link: 'https://example.com/q/1',
    options: ['A', 'B'], externalRef: 'ext:1', status: 'open', answer: null, answeredAt: null,
  });
  expect(typeof item.createdAt).toBe('string');
  expect(typeof item.updatedAt).toBe('string');
  const disk = readFile();
  expect(disk.version).toBe(1);
  expect(disk.items).toEqual([item]);
  expect(Object.keys(disk.items[0]).sort()).toEqual(
    ['answer', 'answeredAt', 'app', 'createdAt', 'externalRef', 'id', 'link', 'options', 'status', 'title', 'updatedAt', 'why'].sort(),
  );
});

test('post on an existing open item updates title, why, link, options', async () => {
  await store.postNeedsYou(base({ why: 'one', options: ['A', 'B'] }));
  const { item, created } = await store.postNeedsYou(base({ title: 'New title', why: 'two', link: 'http://x.y', options: ['C', 'D', 'E'] }));
  expect(created).toBe(false);
  expect(item).toMatchObject({ title: 'New title', why: 'two', link: 'http://x.y', options: ['C', 'D', 'E'], status: 'open' });
  expect(await store.listNeedsYou({})).toHaveLength(1);
});

test('post reports changed: true on create and on a real change, false on an identical re-post', async () => {
  const first = await store.postNeedsYou(base({ options: ['A', 'B'], externalRef: 'ext:1' }));
  expect(first).toMatchObject({ created: true, changed: true });
  const same = await store.postNeedsYou(base({ options: ['A', 'B'], externalRef: 'ext:1' }));
  expect(same).toMatchObject({ created: false, changed: false });
  expect(same.item.updatedAt).toBe(first.item.updatedAt);
  const diff = await store.postNeedsYou(base({ options: ['A', 'C'], externalRef: 'ext:1' }));
  expect(diff).toMatchObject({ created: false, changed: true });
});

test('a re-post replaces externalRef; absent clears it', async () => {
  await store.postNeedsYou(base({ externalRef: 'ext:1' }));
  const r = await store.postNeedsYou(base({ externalRef: 'ext:2' }));
  expect(r).toMatchObject({ changed: true, item: { externalRef: 'ext:2' } });
  expect(readFile().items[0].externalRef).toBe('ext:2');
  const cleared = await store.postNeedsYou(base());
  expect(cleared).toMatchObject({ changed: true, item: { externalRef: null } });
  expect(readFile().items[0].externalRef).toBeNull();
});

test('two identical posts issued together: exactly one reports changed', async () => {
  await store.postNeedsYou(base());
  const results = await Promise.all([
    store.postNeedsYou(base({ title: 'Together' })),
    store.postNeedsYou(base({ title: 'Together' })),
  ]);
  expect(results.filter((r) => r.changed)).toHaveLength(1);
});

test('post on an answered or withdrawn item changes nothing', async () => {
  await store.postNeedsYou(base({ options: ['A', 'B'] }));
  await store.answerNeedsYou({ app: 'portfolio', id: 'q-1', answer: 'A' });
  const r = await store.postNeedsYou(base({ title: 'Changed', options: ['X', 'Y'] }));
  expect(r.created).toBe(false);
  expect(r.changed).toBe(false);
  expect(r.item).toMatchObject({ title: 'Pick a plan', status: 'answered', answer: 'A' });

  await store.postNeedsYou(base({ id: 'q-2' }));
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'q-2' });
  const w = await store.postNeedsYou(base({ id: 'q-2', title: 'Changed' }));
  expect(w.created).toBe(false);
  expect(w.item).toMatchObject({ title: 'Pick a plan', status: 'withdrawn' });
});

test('eleventh open item for one app is refused with NEEDS_YOU_LIMIT', async () => {
  for (let i = 0; i < 10; i++) await store.postNeedsYou(base({ id: `q-${i}` }));
  await expect(store.postNeedsYou(base({ id: 'q-10' }))).rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  // updating an existing open item is still allowed at the cap
  expect((await store.postNeedsYou(base({ id: 'q-3', title: 'Upd' }))).created).toBe(false);
  // another app is fine
  expect((await store.postNeedsYou(base({ app: 'kiln', id: 'q-1' }))).created).toBe(true);
  // withdrawing frees a slot
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'q-0' });
  expect((await store.postNeedsYou(base({ id: 'q-10' }))).created).toBe(true);
});

test('fifty-first open item in total is refused with NEEDS_YOU_LIMIT', async () => {
  for (let a = 0; a < 5; a++) {
    for (let i = 0; i < 10; i++) await store.postNeedsYou(base({ app: `app${a}`, id: `q-${i}` }));
  }
  await expect(store.postNeedsYou(base({ app: 'app9', id: 'q-0' }))).rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  expect(await store.listNeedsYou({ status: 'open' })).toHaveLength(50);
});

test('concurrent posts are serialized', async () => {
  await Promise.all(Array.from({ length: 8 }, (_, i) => store.postNeedsYou(base({ id: `c-${i}` }))));
  expect(readFile().items).toHaveLength(8);
});

test.each([
  ['app empty', { app: '' }],
  ['app too long', { app: 'a'.repeat(41) }],
  ['app bad char', { app: 'my app' }],
  ['app slash', { app: 'a/b' }],
  ['id missing', { id: undefined }],
  ['id bad char', { id: 'has space' }],
  ['id too long', { id: 'a'.repeat(201) }],
  ['externalRef bad', { externalRef: 'bad ref' }],
  ['title empty', { title: '' }],
  ['title too long', { title: 'x'.repeat(201) }],
  ['title two lines', { title: 'a\nb' }],
  ['title carriage return', { title: 'a\rb' }],
  ['why too long', { why: 'x'.repeat(1001) }],
  ['link not http', { link: 'ftp://x.y' }],
  ['link javascript', { link: 'javascript:alert(1)' }],
  ['link too long', { link: `https://${'x'.repeat(1993)}` }],
  ['one option', { options: ['A'] }],
  ['six options', { options: ['A', 'B', 'C', 'D', 'E', 'F'] }],
  ['duplicate options', { options: ['A', 'A'] }],
  ['empty option', { options: ['A', ''] }],
  ['long option', { options: ['A', 'x'.repeat(81)] }],
])('invalid input throws: %s', async (_name, over) => {
  await expect(store.postNeedsYou(base(over))).rejects.toThrow();
  expect(() => store.NeedsYouPostSchema.parse(base(over))).toThrow();
});

test('boundary inputs are accepted', async () => {
  const r = await store.postNeedsYou({
    app: 'a.b_c-D9'.padEnd(40, 'x'),
    id: 'x'.repeat(200),
    title: 't'.repeat(200),
    why: 'w'.repeat(1000),
    link: `https://${'x'.repeat(1992)}`,
    options: ['1', '2', '3', '4', 'o'.repeat(80)],
    externalRef: 'ref:a/b@c',
  });
  expect(r.created).toBe(true);
});

test('answer sets answered on an open item with matching option', async () => {
  await store.postNeedsYou(base({ options: ['A', 'B'] }));
  const item = await store.answerNeedsYou({ app: 'portfolio', id: 'q-1', answer: 'B' });
  expect(item).toMatchObject({ status: 'answered', answer: 'B' });
  expect(typeof item.answeredAt).toBe('string');
  expect(await store.listNeedsYou({ status: 'answered' })).toHaveLength(1);
  // already answered → null
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'q-1', answer: 'A' })).toBeNull();
});

test('answer returns null for no options, value outside options, missing or non-open item', async () => {
  await store.postNeedsYou(base({ id: 'no-opts' }));
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'no-opts', answer: 'A' })).toBeNull();
  await store.postNeedsYou(base({ id: 'opts', options: ['A', 'B'] }));
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'opts', answer: 'C' })).toBeNull();
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'missing', answer: 'A' })).toBeNull();
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'opts' });
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'opts', answer: 'A' })).toBeNull();
  expect((await store.listNeedsYou({ app: 'portfolio', id: 'no-opts' })).find((i) => i.id === 'no-opts').status).toBe('open');
});

test('Done closes an open item without options as answered', async () => {
  expect(store.DONE_ANSWER).toBe('Done');
  await store.postNeedsYou(base());
  const item = await store.answerNeedsYou({ app: 'portfolio', id: 'q-1', answer: 'Done' });
  expect(item).toMatchObject({ id: 'q-1', options: null, status: 'answered', answer: 'Done' });
  expect(typeof item.answeredAt).toBe('string');
  expect(readFile().items).toEqual([item]);
});

test('an item without options refuses every text but Done', async () => {
  await store.postNeedsYou(base());
  for (const answer of ['done', 'Done ', '', 'Approve', null, undefined]) {
    expect(await store.answerNeedsYou({ app: 'portfolio', id: 'q-1', answer })).toBeNull();
  }
  expect(readFile().items[0]).toMatchObject({ status: 'open', answer: null });
});

test('an item with options accepts Done only when it is one of them', async () => {
  await store.postNeedsYou(base({ id: 'ab', options: ['A', 'B'] }));
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'ab', answer: 'Done' })).toBeNull();
  await store.postNeedsYou(base({ id: 'done', options: ['Done', 'Later'] }));
  expect(await store.answerNeedsYou({ app: 'portfolio', id: 'done', answer: 'Done' })).toMatchObject({ answer: 'Done' });
});

test('a tool-risk item without options never accepts Done', async () => {
  await store.postNeedsYou(base({ app: store.CONFIRM_APP }));
  expect(await store.answerNeedsYou({ app: store.CONFIRM_APP, id: 'q-1', answer: 'Done' })).toBeNull();
  expect(readFile().items[0].status).toBe('open');
});

test('Done frees a slot at the app limit, and re-posting the closed id changes nothing', async () => {
  for (let i = 0; i < 10; i++) await store.postNeedsYou(base({ id: `q-${i}` }));
  await expect(store.postNeedsYou(base({ id: 'q-10' }))).rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  const closed = await store.answerNeedsYou({ app: 'portfolio', id: 'q-0', answer: 'Done' });
  expect((await store.postNeedsYou(base({ id: 'q-10' }))).created).toBe(true);
  const again = await store.postNeedsYou(base({ id: 'q-0', title: 'Changed' }));
  expect(again).toEqual({ item: closed, created: false, changed: false });
  expect(again.item.status).toBe('answered');
});

test('withdraw sets withdrawn on an open item, else null', async () => {
  await store.postNeedsYou(base());
  const item = await store.withdrawNeedsYou({ app: 'portfolio', id: 'q-1' });
  expect(item).toMatchObject({ status: 'withdrawn' });
  expect(await store.withdrawNeedsYou({ app: 'portfolio', id: 'q-1' })).toBeNull();
  expect(await store.withdrawNeedsYou({ app: 'portfolio', id: 'nope' })).toBeNull();
});

test('list filters by app and status', async () => {
  await store.postNeedsYou(base({ id: 'a' }));
  await store.postNeedsYou(base({ id: 'b' }));
  await store.postNeedsYou(base({ app: 'kiln', id: 'a' }));
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'b' });
  expect(await store.listNeedsYou({ app: 'portfolio' })).toHaveLength(2);
  expect(await store.listNeedsYou({ app: 'portfolio', status: 'open' })).toHaveLength(1);
  expect(await store.listNeedsYou({ status: 'withdrawn' })).toHaveLength(1);
  expect(await store.listNeedsYou()).toHaveLength(3);
});

test('closed items older than 14 days are dropped at the next write', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
  await store.postNeedsYou(base({ id: 'ans', options: ['A', 'B'] }));
  await store.postNeedsYou(base({ id: 'wd' }));
  await store.postNeedsYou(base({ id: 'open' }));
  await store.answerNeedsYou({ app: 'portfolio', id: 'ans', answer: 'A' });
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'wd' });

  vi.setSystemTime(new Date('2026-11-14T23:00:00Z'));
  await store.postNeedsYou(base({ id: 'fresh' }));
  expect(readFile().items.map((i) => i.id).sort()).toEqual(['ans', 'fresh', 'open', 'wd']);

  vi.setSystemTime(new Date('2026-11-15T00:00:01Z'));
  // a read alone does not drop
  expect(await store.listNeedsYou({})).toHaveLength(4);
  await store.postNeedsYou(base({ id: 'later' }));
  expect(readFile().items.map((i) => i.id).sort()).toEqual(['fresh', 'later', 'open']);
});

// --- session notes -------------------------------------------------------------

const SESSION = '11111111-2222-4333-8444-555555555555';
const note = (over = {}) => ({
  cwd: path.join(tmp, 'proj'), epicId: 'epic-1', sessionId: SESSION, step: 'Approve the login', why: 'Only you can', ...over,
});
const openItems = () => store.listNeedsYou({ status: 'open' });
/** Everything under tmp: an Epic event log would show up as extra files. */
const filesUnderTmp = () => fs.readdirSync(tmp, { recursive: true }).map(String);

test('postSessionNote posts one open item without options and returns it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const item = await store.postSessionNote(note());
  expect(item).toMatchObject({
    app: 'session.proj', id: `${SESSION}:${Date.now()}`, title: 'Approve the login', why: 'Only you can',
    epicId: 'epic-1', cwd: path.join(tmp, 'proj'), options: null, status: 'open',
  });
  expect(readFile().items).toEqual([item]);
});

test.each([
  ['My  Cool (new) app', 'session.My-Cool-new-app'],
  ['a.b_c-D9', 'session.a.b_c-D9'],
  ['p'.repeat(60), `session.${'p'.repeat(32)}`],
])('a session note of project folder %s has app %s', async (folder, app) => {
  const item = await store.postSessionNote(note({ cwd: path.join(tmp, folder) }));
  expect(item.app).toBe(app);
  expect(item.app.length).toBeLessThanOrEqual(40);
});

test('another text replaces the open note, even in the same millisecond', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const first = await store.postSessionNote(note());
  const second = await store.postSessionNote(note({ step: 'Other step' }));
  const third = await store.postSessionNote(note({ step: 'Other step', why: 'Other why' }));
  expect(new Set([first.id, second.id, third.id]).size).toBe(3);
  expect(await openItems()).toEqual([third]);
  expect(readFile().items.map((i) => i.status)).toEqual(['withdrawn', 'withdrawn', 'open']);
});

test('two notes of one session at the same time leave exactly one open', async () => {
  await Promise.all([store.postSessionNote(note({ step: 'One' })), store.postSessionNote(note({ step: 'Two' }))]);
  expect((await openItems()).map((i) => i.title)).toEqual(['Two']);
});

test('the same step and why writes nothing and returns the open note', async () => {
  const first = await store.postSessionNote(note({ why: undefined }));
  const before = fs.statSync(paths.needsYouPath(), { bigint: true });
  expect(await store.postSessionNote(note({ why: undefined }))).toEqual(first);
  const after = fs.statSync(paths.needsYouPath(), { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
});

test('a refused note leaves the old one open', async () => {
  const first = await store.postSessionNote(note());
  await expect(store.postSessionNote(note({ step: 'a\nb' }))).rejects.toThrow();
  await expect(store.postSessionNote(note({ step: 'x'.repeat(201) }))).rejects.toThrow();
  // the session's next note belongs to a project that is already full
  for (let i = 0; i < 10; i++) await store.postSessionNote(note({ cwd: path.join(tmp, 'full'), sessionId: `s-${i}` }));
  await expect(store.postSessionNote(note({ cwd: path.join(tmp, 'full'), step: 'New' })))
    .rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  expect(await store.listNeedsYou({ app: 'session.proj' })).toEqual([first]);
});

test('after Done a later note of the same session is a new open note', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  const first = await store.postSessionNote(note());
  expect(await store.answerNeedsYou({ app: first.app, id: first.id, answer: store.DONE_ANSWER }))
    .toMatchObject({ status: 'answered' });
  const next = await store.postSessionNote(note());
  expect(next.id).not.toBe(first.id);
  expect(await openItems()).toEqual([next]);
});

test('session notes append no Epic event; another linked item still does', async () => {
  const cwd = path.join(tmp, 'proj');
  fs.mkdirSync(cwd);
  await store.postSessionNote(note());
  const replaced = await store.postSessionNote(note({ step: 'Two' }));
  await store.answerNeedsYou({ app: replaced.app, id: replaced.id, answer: store.DONE_ANSWER });
  await store.postSessionNote(note({ step: 'Three' }));
  await store.clearSessionNotes({ sessionId: SESSION });
  expect(filesUnderTmp().sort()).toEqual(['needs-you.json', 'proj']);
  await store.postNeedsYou(base({ epicId: 'epic-1', cwd }));
  expect(filesUnderTmp().length).toBeGreaterThan(2);
});

test('clearSessionNotes withdraws only the open notes of that session', async () => {
  const mine = await store.postSessionNote(note());
  const other = await store.postSessionNote(note({ sessionId: `${SESSION}0` }));
  const { item: outside } = await store.postNeedsYou(base({ id: `${SESSION}:1` }));
  expect(await store.clearSessionNotes({ sessionId: SESSION })).toBe(1);
  expect(await openItems()).toEqual([other, outside]);
  expect(readFile().items.find((i) => i.id === mine.id).status).toBe('withdrawn');
});

test("the session's note and the app's note stay open together, each replaced only by its own kind", async () => {
  const question = await store.postSessionNote(note());
  expect(question.from).toBe('session');
  // the same text from the app is still its own note
  const same = await store.postSessionNote(note({ from: 'app' }));
  expect(same.from).toBe('app');
  expect(await openItems()).toEqual([question, same]);
  const app = await store.postSessionNote(note({ from: 'app', step: 'Not delivered' }));
  expect(await openItems()).toEqual([question, app]);
  const next = await store.postSessionNote(note({ step: 'Next question' }));
  expect(await openItems()).toEqual([app, next]);
});

test.each([['session'], ['app']])('Done on the %s note leaves the other one open', async (from) => {
  const notes = [await store.postSessionNote(note()), await store.postSessionNote(note({ from: 'app' }))];
  const done = notes.find((n) => n.from === from);
  await store.answerNeedsYou({ app: done.app, id: done.id, answer: store.DONE_ANSWER });
  expect(await openItems()).toEqual(notes.filter((n) => n !== done));
});

test("clearSessionNotes withdraws one kind with 'from', both without it", async () => {
  await store.postSessionNote(note());
  const app = await store.postSessionNote(note({ from: 'app' }));
  expect(await store.clearSessionNotes({ sessionId: SESSION, from: 'session' })).toBe(1);
  expect(await openItems()).toEqual([app]);
  await store.postSessionNote(note());
  expect(await store.clearSessionNotes({ sessionId: SESSION })).toBe(2);
  expect(await openItems()).toEqual([]);
});

test("a stored note without 'from' loads and counts as the session's", async () => {
  await store.postSessionNote(note());
  const file = readFile();
  delete file.items[0].from;
  fs.writeFileSync(paths.needsYouPath(), JSON.stringify(file));
  const app = await store.postSessionNote(note({ from: 'app' }));
  expect(await openItems()).toEqual([file.items[0], app]);
  const next = await store.postSessionNote(note({ step: 'New' }));
  expect(await openItems()).toEqual([app, next]);
});

test("an unknown 'from' is refused, and an outside post cannot set it", async () => {
  await expect(store.postSessionNote(note({ from: 'owner' }))).rejects.toThrow();
  await expect(store.clearSessionNotes({ sessionId: SESSION, from: 'owner' })).rejects.toThrow();
  const { item } = await store.postNeedsYou(base({ from: 'app' }));
  expect(item).not.toHaveProperty('from');
});

test('clearSessionNotes writes nothing when none matches', async () => {
  expect(await store.clearSessionNotes({ sessionId: SESSION })).toBe(0);
  expect(filesUnderTmp()).toEqual([]);
  await store.postNeedsYou(base());
  const before = fs.statSync(paths.needsYouPath(), { bigint: true });
  expect(await store.clearSessionNotes({ sessionId: SESSION })).toBe(0);
  const after = fs.statSync(paths.needsYouPath(), { bigint: true });
  expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
  fs.writeFileSync(paths.needsYouPath(), '{not json');
  expect(await store.clearSessionNotes({ sessionId: SESSION })).toBe(0);
  expect(filesUnderTmp()).toEqual(['needs-you.json']);
});

test('ten open notes of one project: an eleventh is refused, a replace still works', async () => {
  for (let i = 0; i < 10; i++) await store.postSessionNote(note({ sessionId: `s-${i}` }));
  await expect(store.postSessionNote(note())).rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  expect(await store.postSessionNote(note({ sessionId: 's-3', step: 'New' }))).toMatchObject({ title: 'New', status: 'open' });
  expect(await openItems()).toHaveLength(10);
});

test('fifty open items in all: a new note is refused, a replace still works', async () => {
  await store.postSessionNote(note());
  for (let i = 0; i < 49; i++) await store.postNeedsYou(base({ app: `app${i % 5}`, id: `q-${i}` }));
  await expect(store.postSessionNote(note({ sessionId: 's-new' }))).rejects.toMatchObject({ code: 'NEEDS_YOU_LIMIT' });
  expect(await store.postSessionNote(note({ step: 'New' }))).toMatchObject({ title: 'New', status: 'open' });
  expect(await openItems()).toHaveLength(50);
});

// --- removeEpicItems -------------------------------------------------------------

/** Two items of epic-1 in `proj` (one closed note, one outside item) among three others. */
async function seedEpicItems() {
  const cwd = path.join(tmp, 'proj');
  const { item: unlinked } = await store.postNeedsYou(base({ id: 'unlinked' }));
  const mine = await store.postSessionNote(note());
  await store.answerNeedsYou({ app: mine.app, id: mine.id, answer: store.DONE_ANSWER });
  const otherCwd = await store.postSessionNote(note({ cwd: path.join(tmp, 'proj2'), sessionId: 's-2' }));
  await store.postNeedsYou(base({ id: 'linked', epicId: 'epic-1', cwd }));
  const otherEpic = await store.postSessionNote(note({ epicId: 'epic-10', sessionId: 's-3' }));
  return { cwd, others: [unlinked, otherCwd, otherEpic] };
}

/** Name → text of every file under tmp: equal snapshots mean nothing was written, renamed or appended. */
const snapshot = () => Object.fromEntries(filesUnderTmp()
  .filter((f) => fs.statSync(path.join(tmp, f)).isFile())
  .map((f) => [f, `${fs.statSync(path.join(tmp, f), { bigint: true }).ino}:${fs.readFileSync(path.join(tmp, f), 'utf8')}`]));

test('removeEpicItems drops open and closed items of one session and keeps the rest in order', async () => {
  const { cwd, others } = await seedEpicItems();
  const logs = () => { const { 'needs-you.json': _store, ...rest } = snapshot(); return rest; };
  const before = logs();
  expect(await store.removeEpicItems({ cwd, epicId: 'epic-1' })).toEqual({ removed: 2, file: paths.needsYouPath() });
  expect(readFile()).toEqual({ version: 1, items: others });
  expect(logs()).toEqual(before);
});

test('removeEpicItems with dryRun gives the same answer and writes nothing', async () => {
  const { cwd } = await seedEpicItems();
  const before = snapshot();
  const dry = await store.removeEpicItems({ cwd, epicId: 'epic-1', dryRun: true });
  expect(snapshot()).toEqual(before);
  expect(await store.removeEpicItems({ cwd, epicId: 'epic-1' })).toEqual(dry);
});

test('removeEpicItems writes nothing when none matches or the file is missing', async () => {
  const none = { removed: 0, file: paths.needsYouPath() };
  const cwd = path.join(tmp, 'proj');
  expect(await store.removeEpicItems({ cwd, epicId: 'epic-1' })).toEqual(none);
  expect(filesUnderTmp()).toEqual([]);
  await seedEpicItems();
  const before = snapshot();
  expect(await store.removeEpicItems({ cwd, epicId: 'epic-2' })).toEqual(none);
  // cwd is compared as the exact stored text
  expect(await store.removeEpicItems({ cwd: `${cwd}/`, epicId: 'epic-1' })).toEqual(none);
  expect(snapshot()).toEqual(before);
});

test('removeEpicItems counts only matched items when the write also prunes old ones', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
  await store.postNeedsYou(base({ id: 'old' }));
  await store.withdrawNeedsYou({ app: 'portfolio', id: 'old' });
  await store.postSessionNote(note());
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  expect(await store.removeEpicItems({ cwd: path.join(tmp, 'proj'), epicId: 'epic-1' })).toMatchObject({ removed: 1 });
  expect(readFile().items).toEqual([]);
});

test('removeEpicItems waits its turn in the write queue', async () => {
  const [, result, { item: later }] = await Promise.all([
    store.postSessionNote(note()),
    store.removeEpicItems({ cwd: path.join(tmp, 'proj'), epicId: 'epic-1' }),
    store.postNeedsYou(base()),
  ]);
  expect(result.removed).toBe(1);
  expect(readFile().items).toEqual([later]);
});

test.each([
  ['epicId missing', { epicId: undefined }],
  ['epicId unsafe', { epicId: '../x' }],
  ['cwd missing', { cwd: undefined }],
  ['cwd relative', { cwd: 'proj' }],
])('removeEpicItems refuses %s', async (_name, over) => {
  const { cwd } = await seedEpicItems();
  const before = snapshot();
  await expect(store.removeEpicItems({ cwd, epicId: 'epic-1', ...over })).rejects.toThrow();
  expect(snapshot()).toEqual(before);
});

test.each([[false], [true]])('removeEpicItems rejects on a corrupt or unreadable store (dryRun %s)', async (dryRun) => {
  const file = paths.needsYouPath();
  const args = { cwd: path.join(tmp, 'proj'), epicId: 'epic-1', dryRun };
  fs.writeFileSync(file, '{not json');
  const before = snapshot();
  await expect(store.removeEpicItems(args)).rejects.toThrow(file);
  expect(snapshot()).toEqual(before);
  // a folder in its place cannot be read as a file
  fs.rmSync(file);
  fs.mkdirSync(file);
  await expect(store.removeEpicItems(args)).rejects.toThrow(file);
  expect(filesUnderTmp()).toEqual(['needs-you.json']);
});
