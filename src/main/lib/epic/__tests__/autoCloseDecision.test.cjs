import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decideAutoClose } = require('../autoCloseDecision.cjs');

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const record = (over = {}) => ({ state: 'verified', blocked: null, refuted: [], unvalidated: [], ...over });
const link = (slug, { fixes = [], dependsOn = [] } = {}) => ({ slug, fixes, dependsOn });

/** A session that may close; each test changes one thing. */
const input = (over = {}) => ({
  status: 'active',
  onlyOutsideWaits: true,
  record: record(),
  links: [],
  finished: ['work'],
  waitingValidators: ['validate-live'],
  needsInput: false,
  openNotes: 0,
  waitingScripts: 0,
  chatBusy: false,
  reportsInFlight: 0,
  resultsDelivered: true,
  lastActivityAt: NOW - 60 * MIN,
  lastReopenedAt: null,
  lastReopenedBy: null,
  lastTurnAt: NOW - 60 * MIN,
  lastDigestAt: null,
  worktreeClean: true,
  now: NOW,
  idleMs: 30 * MIN,
  ...over,
});

const refuses = (over, reason) => {
  const d = decideAutoClose(input(over));
  expect(d).toEqual({ close: false, reason: expect.stringMatching(reason) });
};
const closes = (over) => expect(decideAutoClose(input(over))).toEqual({ close: true, reason: expect.any(String) });

const refutedRecord = (...slugs) => {
  const prds = slugs.map((slug) => ({ slug, reason: 'missed' }));
  return record({ state: 'blocked', blocked: { kind: 'refuted', prds }, refuted: prds });
};

describe('decideAutoClose', () => {
  it('closes when only outside waits are left', () => closes({}));

  it('does not change its input', () => {
    const i = input({ record: refutedRecord('work'), links: [link('fix', { fixes: ['work'] })] });
    const before = structuredClone(i);
    decideAutoClose(i);
    expect(i).toEqual(before);
  });

  describe('refusals', () => {
    it.each([
      ['session not active', { status: 'completed' }, /not active/],
      ['other work left', { onlyOutsideWaits: false }, /other work/],
      ['open question', { needsInput: true }, /question/],
      ['open Needs you note', { openNotes: 1 }, /Needs you/],
      ['video script waiting', { waitingScripts: 1 }, /video script/],
      ['busy chat', { chatBusy: true }, /busy/],
      ['report in flight', { reportsInFlight: 1 }, /on its way/],
      ['results not delivered', { resultsDelivered: false }, /results/],
      ['recent activity', { lastActivityAt: NOW - 30 * MIN + 1 }, /recent/],
      ['unknown last activity', { lastActivityAt: null }, /last chat activity/],
      ['uncommitted edits', { worktreeClean: false }, /uncommitted/],
      ['working state', { record: record({ state: 'working' }) }, /state is working/],
      ['blocked by a failure', { record: record({ state: 'blocked', blocked: { kind: 'failed', prds: [] } }) }, /blocked: failed/],
    ])('%s', (_name, over, reason) => refuses(over, reason));

    it('closes at exactly idleMs', () => closes({ lastActivityAt: NOW - 30 * MIN }));

    it('any missing input', () => {
      expect(decideAutoClose(undefined).close).toBe(false);
      for (const key of Object.keys(input())) {
        if (key === 'lastReopenedBy') continue; // unknown is allowed: treated as 'user'
        expect(decideAutoClose(input({ [key]: undefined })).close, key).toBe(false);
      }
    });

    it('malformed links, lists and record', () => {
      refuses({ links: [{ slug: 'a', fixes: [] }] }, /links/);
      refuses({ finished: [1] }, /finished/);
      refuses({ record: { state: 'verified', blocked: null, refuted: [] } }, /record/);
      refuses({ record: record({ state: 'blocked', blocked: { kind: 'refuted', prds: [] } }) }, /record/);
    });
  });

  describe('refuted work', () => {
    const covered = {
      record: refutedRecord('work'),
      finished: ['work', 'fix'],
      links: [link('12-fix', { fixes: ['11-work'] }), link('13-validate-live', { dependsOn: ['12-fix'] })],
    };

    it('refuses an unrepaired one', () => refuses({ record: refutedRecord('work') }, /work.*not repaired/));

    it('refuses a repair that has not finished', () => refuses({ ...covered, finished: ['work'] }, /not repaired/));

    it('refuses a finished repair that no waiting validator covers', () =>
      refuses({ ...covered, waitingValidators: ['validate-other'] }, /no waiting check covers/));

    it('closes when a waiting validator depends on the finished repair', () => closes(covered));

    it('follows dependencies through other PRDs, and survives a cycle', () =>
      closes({
        ...covered,
        links: [
          link('fix', { fixes: ['work'], dependsOn: ['middle'] }),
          link('middle', { dependsOn: ['fix'] }),
          link('validate-live', { dependsOn: ['middle'] }),
        ],
      }));

    it('refuses when only one of two finished repairs is covered', () =>
      refuses({
        ...covered,
        finished: ['work', 'fix', 'fix-2'],
        links: [...covered.links, link('fix-2', { fixes: ['work'] })],
      }, /no waiting check covers/));

    it('refuses when one of two refuted PRDs has no repair', () =>
      refuses({ ...covered, record: refutedRecord('work', 'extra') }, /extra.*not repaired/));

    it('ignores a refuted PRD that is already repaired', () =>
      closes({ record: record({ refuted: [{ slug: 'work', reason: 'missed', repairedBy: ['fix'] }] }) }));

    it('refuses a stopped PRD hidden behind the refuted one', () =>
      refuses({ ...covered, record: { ...covered.record, prds: { failed: 1, needsReview: 0, quarantined: 0 } } }, /stopped/));
  });

  describe('unvalidated work', () => {
    const inReview = { record: record({ state: 'in_review', unvalidated: ['work'] }) };

    it('refuses when no waiting validator depends on it', () => refuses(inReview, /work.*not been checked/));

    it('closes when a waiting validator depends on it', () =>
      closes({ ...inReview, links: [link('validate-live', { dependsOn: ['work'] })] }));
  });

  describe('after a reopen', () => {
    const at = NOW - 90 * MIN;
    const before = at - MIN;
    const after = at + MIN;

    it.each(['user', null, undefined, 'someone'])('by %s: needs a chat turn, a digest does not count', (by) => {
      const reopened = { lastReopenedAt: at, lastReopenedBy: by };
      refuses({ ...reopened, lastTurnAt: before, lastDigestAt: after }, /reopened/);
      refuses({ ...reopened, lastTurnAt: null }, /reopened/);
      closes({ ...reopened, lastTurnAt: after });
    });

    it('by the scheduler: a chat turn or a digest counts', () => {
      const reopened = { lastReopenedAt: at, lastReopenedBy: 'scheduler' };
      refuses({ ...reopened, lastTurnAt: before, lastDigestAt: before }, /reopened/);
      refuses({ ...reopened, lastTurnAt: null, lastDigestAt: null }, /reopened/);
      closes({ ...reopened, lastTurnAt: before, lastDigestAt: after });
      closes({ ...reopened, lastTurnAt: after });
    });
  });
});
