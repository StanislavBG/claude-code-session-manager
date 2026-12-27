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
  vi.restoreAllMocks();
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
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const bad of ['{not json', '[]', '{"entries":[null,{"id":1}]}']) {
      fs.writeFileSync(chatReportsPath(), bad);
      assert.equal(store.findByHandler('h1'), null);
      assert.deepEqual(store.notesFor('s1', { prompt: '' }), { ids: [], text: '' });
    }
    openOne('h1');
    assert.equal(store.findByHandler('h1').state, 'handling');
  });
});

describe('bind and discard', () => {
  it('bind renames a handling entry and nothing else', () => {
    const e = openOne('report-1');
    assert.equal(store.bind('report-1', '7-report-1'), true);
    assert.deepEqual(store.findByHandler('7-report-1'), { ...e, handlerSlug: '7-report-1' });
    assert.equal(store.findByHandler('report-1'), null);
    assert.equal(store.bind('nope', '8-nope'), false);
    openOne('report-2');
    assert.equal(store.bind('report-2', '7-report-1'), false, 'a slug another entry holds');
    assert.equal(store.bind('report-2', ''), false);
    store.claim('7-report-1');
    assert.equal(store.bind('7-report-1', '9-x'), false);
    store.markSent('7-report-1');
    assert.equal(store.bind('7-report-1', '9-x'), false);
  });

  it('discard removes an open entry only', () => {
    for (const s of ['handling', 'applying', 'sent', 'noted']) openOne(s);
    store.claim('applying');
    store.markSent('sent');
    store.markNoted('noted', 'n');
    assert.deepEqual(['handling', 'applying', 'sent', 'noted', 'nope'].map(store.discard), [true, true, false, false, false]);
    assert.equal(store.findByHandler('handling'), null);
    assert.equal(store.findByHandler('applying'), null);
    assert.equal(store.findByHandler('sent').state, 'sent');
    assert.equal(store.findByHandler('noted').state, 'noted');
  });
});

describe('openNoted', () => {
  const report = { cwd: '/p', epicId: 'e1', sessionId: 's1', kind: 'reviewed', prompt: 'p', handlerSlug: 'h1' };

  it('writes one noted entry in a single write, once per handler', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    assert.equal(store.openNoted(report, 'all good'), true);
    assert.equal(rename.mock.calls.length, 1);
    const e = store.findByHandler('h1');
    assert.equal(e.state, 'noted');
    assert.equal(e.summary, 'all good');
    assert.ok(Date.parse(e.settledAt));
    assert.deepEqual(store.notesFor('s1').ids, [e.id]);

    assert.equal(store.openNoted(report, 'again'), false);
    assert.equal(rename.mock.calls.length, 1);
    assert.deepEqual(store.findByHandler('h1'), e);
  });

  it('throws when the write fails or a field is missing', () => {
    assert.throws(() => store.openNoted({ ...report, prompt: '' }, 'x'), /prompt/);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
    assert.throws(() => store.openNoted(report, 'x'), /disk full/);
  });
});

describe('a bad store file', () => {
  const corrupt = () => `${chatReportsPath()}.corrupt`;
  let logged;
  beforeEach(() => { logged = vi.spyOn(console, 'error').mockImplementation(() => {}); });

  it('is copied and logged once, replacing an older copy, before it is overwritten', () => {
    const bads = ['{not json', '[]', '{"version":1}', ''];
    bads.forEach((bad, i) => {
      fs.writeFileSync(chatReportsPath(), bad);
      store.findByHandler('h1');
      store.notesFor('s1');
      assert.equal(logged.mock.calls.length, i + 1, JSON.stringify(bad));
      openOne('h1');
      assert.equal(logged.mock.calls.length, i + 1);
      assert.equal(fs.readFileSync(corrupt(), 'utf8'), bad);
      assert.equal(store.findByHandler('h1').state, 'handling');
    });
  });

  it('that cannot be read either is moved aside by the next write', () => {
    openOne('old');
    const before = fs.readFileSync(chatReportsPath(), 'utf8');
    const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(denied);
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation(denied);
    assert.equal(store.findByHandler('old'), null);
    assert.equal(fs.existsSync(corrupt()), false, 'a read moves nothing');
    openOne('new');
    read.mockRestore();
    copy.mockRestore();
    assert.equal(logged.mock.calls.length, 1);
    assert.equal(fs.readFileSync(corrupt(), 'utf8'), before);
    assert.equal(store.findByHandler('new').state, 'handling');
  });

  it('a missing file logs nothing', () => {
    assert.equal(store.findByHandler('h1'), null);
    openOne('h1');
    assert.equal(logged.mock.calls.length, 0);
    assert.equal(fs.existsSync(corrupt()), false);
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

describe('removeForSession', () => {
  const raw = () => fs.readFileSync(chatReportsPath(), 'utf8');
  const entries = () => JSON.parse(raw()).entries;
  afterEach(() => { assert.equal(fs.existsSync(`${chatReportsPath()}.corrupt`), false); });

  it('removes every state by epicId or sessionId and leaves other sessions unchanged', () => {
    for (const s of ['handling', 'applying', 'sent', 'noted']) openOne(s, { sessionId: 'other-chat' });
    store.claim('applying');
    store.markSent('sent');
    store.markNoted('noted', 'n');
    openOne('by-session', { epicId: 'e9' });
    const kept = openOne('kept', { epicId: 'e2', sessionId: 's2' });
    const file = chatReportsPath();
    assert.deepEqual(store.removeForSession({ ids: ['e1'] }), { removed: 4, file });
    assert.deepEqual(store.removeForSession({ ids: ['x', 's1'] }), { removed: 1, file });
    assert.deepEqual(entries(), [kept]);
  });

  it('a dry run, an empty ids list and no match write nothing', () => {
    openOne('h1');
    // Compact text and an invalid entry: any write would change both.
    fs.writeFileSync(chatReportsPath(), JSON.stringify({ version: 1, entries: [...entries(), { epicId: 'e1' }] }));
    const before = raw();
    const count = (opts) => store.removeForSession(opts).removed;
    assert.equal(count({ ids: ['e1'], dryRun: true }), 1);
    assert.equal(count({ ids: [] }), 0);
    assert.equal(count({ ids: ['nope'] }), 0);
    assert.equal(raw(), before);
    assert.equal(count({ ids: ['e1'] }), 1, 'the invalid entry is dropped but not counted');
    assert.deepEqual(entries(), []);
  });

  it('a missing file removes nothing and is not created', () => {
    assert.deepEqual(store.removeForSession({ ids: ['e1'] }), { removed: 0, file: chatReportsPath() });
    assert.equal(fs.existsSync(chatReportsPath()), false);
  });

  it('throws on a bad file, names it, and changes nothing', () => {
    for (const bad of ['private text', '', '[]', 'null', '{"entries":{}}']) {
      fs.writeFileSync(chatReportsPath(), bad);
      for (const dryRun of [false, true]) {
        assert.throws(() => store.removeForSession({ ids: ['e1'], dryRun }),
          (err) => err.message.includes(chatReportsPath()) && !err.message.includes('private'));
      }
      assert.equal(raw(), bad);
    }
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    assert.throws(() => store.removeForSession({ ids: ['e1'] }), (err) => err.message.includes(chatReportsPath()));
    read.mockRestore();
    assert.equal(raw(), '{"entries":{}}');
  });
});
