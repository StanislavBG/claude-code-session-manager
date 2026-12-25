'use strict';
// Run: timeout 120 npx vitest run src/main/lib/epic/__tests__/chatReportStore.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../chatReportStore.cjs');
const { chatReportsPath } = require('../../scheduler/schedulerPaths.cjs');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

let home;
let prevHome;
beforeEach(() => {
  prevHome = process.env.SM_SCHEDULER_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-reports-'));
  process.env.SM_SCHEDULER_HOME = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.SM_SCHEDULER_HOME;
  else process.env.SM_SCHEDULER_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function openOne(handlerSlug, extra = {}) {
  return store.open({ cwd: '/p', epicId: 'e1', sessionId: 's1', kind: 'settle-digest', prompt: `report for ${handlerSlug}`, handlerSlug, ...extra });
}

describe('open and find', () => {
  it('stores a handling entry under SM_SCHEDULER_HOME and dedupes handlerSlug', () => {
    assert.equal(chatReportsPath(), path.join(home, 'chat-reports.json'));
    const a = openOne('h1');
    assert.equal(a.state, 'handling');
    assert.ok(Date.parse(a.at));
    assert.deepEqual(openOne('h1', { prompt: 'other' }), a);
    assert.deepEqual(JSON.parse(fs.readFileSync(chatReportsPath(), 'utf8')), { version: 1, entries: [a] });
    assert.deepEqual(store.findByHandler('h1'), a);
    assert.equal(store.findByHandler('nope'), null);
  });

  it('refuses a report it could not send back later', () => {
    for (const key of ['cwd', 'epicId', 'sessionId', 'kind', 'prompt', 'handlerSlug']) {
      assert.throws(() => openOne('h1', { [key]: '' }), new RegExp(key));
    }
  });

  it('findOpenForSession returns the newest open entry or null', () => {
    assert.equal(store.findOpenForSession('s1'), null);
    openOne('h1');
    openOne('h2');
    openOne('h3', { sessionId: 's2' });
    assert.equal(store.findOpenForSession('s1').handlerSlug, 'h2');
    store.claim('h2');
    assert.equal(store.findOpenForSession('s1').handlerSlug, 'h2');
    store.markSent('h2');
    assert.equal(store.findOpenForSession('s1').handlerSlug, 'h1');
    store.markNoted('h1', 'done');
    assert.equal(store.findOpenForSession('s1'), null);
  });

  it('reads a corrupt store file as empty and recovers on the next open', () => {
    for (const bad of ['{not json', '[]', '{"entries":[null,{"id":1}]}']) {
      fs.writeFileSync(chatReportsPath(), bad);
      assert.equal(store.findByHandler('h1'), null);
      assert.deepEqual(store.notesFor('s1', { prompt: '' }), { ids: [], text: '' });
    }
    openOne('h1');
    assert.equal(store.findByHandler('h1').state, 'handling');
  });
});

describe('claim and settle', () => {
  it('claims only a handling entry', () => {
    openOne('h1');
    assert.equal(store.claim('h1'), true);
    const e = store.findByHandler('h1');
    assert.equal(e.state, 'applying');
    assert.ok(Date.parse(e.claimedAt));
    assert.equal(store.claim('h1'), false);
    store.markSent('h1');
    assert.equal(store.claim('h1'), false);
    assert.equal(store.claim('nope'), false);
  });

  it('settles exactly once, from handling or applying', () => {
    openOne('h1');
    openOne('h2');
    store.claim('h2');
    assert.equal(store.markSent('h1'), true);
    assert.equal(store.markNoted('h1', 'late'), false);
    assert.equal(store.markSent('h1'), false);
    assert.equal(store.findByHandler('h1').state, 'sent');
    assert.equal(store.markNoted('h2', 'fixed it'), true);
    assert.equal(store.markSent('h2'), false);
    assert.equal(store.markNoted('h2', 'again'), false);
    const e = store.findByHandler('h2');
    assert.equal(e.state, 'noted');
    assert.equal(e.summary, 'fixed it');
    assert.ok(Date.parse(e.settledAt));
    assert.equal(store.markSent('nope'), false);
  });
});

describe('notesFor and ackNotes', () => {
  it('is empty with nothing to say', () => {
    openOne('h1');
    store.markSent('h1');
    assert.deepEqual(store.notesFor('s1', { prompt: 'hi' }), { ids: [], text: '' });
    assert.deepEqual(store.notesFor('s1'), { ids: [], text: '' });
  });

  it('names noted summaries and open reports; ids holds only the noted', () => {
    const noted = openOne('h-noted');
    openOne('h-handling');
    openOne('h-applying');
    openOne('h-other', { sessionId: 's2' });
    store.markNoted('h-noted', `S${'x'.repeat(3000)}`);
    store.claim('h-applying');
    const { ids, text } = store.notesFor('s1', { prompt: 'hi' });
    assert.deepEqual(ids, [noted.id]);
    assert.ok(text.includes(`S${'x'.repeat(1999)}`));
    assert.ok(!text.includes('x'.repeat(2000)));
    assert.match(text, /h-handling.*[Dd]o not act on/);
    assert.match(text, /h-applying.*[Dd]o not act on/);
    assert.ok(!text.includes('h-other'));

    store.ackNotes(ids);
    const after = store.notesFor('s1', { prompt: 'hi' });
    assert.deepEqual(after.ids, []);
    assert.ok(!after.text.includes('h-noted'));
    assert.ok(after.text.includes('h-handling'));
  });

  it('leaves out an open report the prompt already carries', () => {
    const e = openOne('h1');
    assert.deepEqual(store.notesFor('s1', { prompt: `before\n${e.prompt}\nafter` }), { ids: [], text: '' });
  });

  it('ackNotes never touches an open entry', () => {
    const e = openOne('h1');
    store.ackNotes([e.id]);
    assert.deepEqual(store.findByHandler('h1'), e);
  });
});

describe('orphans and prune', () => {
  it('finds dead handling entries after 10 min and applying ones 30 min after the claim', () => {
    openOne('live');
    openOne('dead');
    openOne('claimed');
    store.claim('claimed');
    const t = Date.now();
    const slugs = (now) => store.orphans({ liveSlugs: ['live'], now }).map((e) => e.handlerSlug);
    assert.deepEqual(slugs(t + 9 * MIN), []);
    assert.deepEqual(slugs(t + 11 * MIN), ['dead']);
    assert.deepEqual(slugs(t + 31 * MIN), ['dead', 'claimed']);
    const [dead, claimed] = store.orphans({ liveSlugs: new Set(['live']), now: t + 31 * MIN });
    assert.equal(claimed.actionsMayBeApplied, true);
    assert.equal(dead.actionsMayBeApplied, false);
    assert.equal(dead.prompt, 'report for dead');
  });

  it('prunes settled entries 14 days after settledAt, never open ones', () => {
    for (const s of ['sent', 'noted', 'acked', 'handling', 'applying']) openOne(s);
    store.markSent('sent');
    store.markNoted('noted', 'n');
    const { id } = store.findByHandler('acked');
    store.markNoted('acked', 'a');
    store.ackNotes([id]);
    store.claim('applying');
    const t = Date.now();
    assert.equal(store.prune({ now: t + 13 * DAY }), 0);
    assert.equal(store.prune({ now: t + 15 * DAY }), 3);
    const left = JSON.parse(fs.readFileSync(chatReportsPath(), 'utf8')).entries.map((e) => e.handlerSlug);
    assert.deepEqual(left, ['handling', 'applying']);
  });
});
