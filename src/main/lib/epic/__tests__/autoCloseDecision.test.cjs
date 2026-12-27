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

const decide = (over) => decideAutoClose(input(over));
const refused = (reason) => ({ close: false, reason: expect.stringMatching(reason) });
const CLOSED = { close: true, reason: expect.any(String) };

const refutedRecord = (...slugs) => {
  const prds = slugs.map((slug) => ({ slug, reason: 'missed' }));
  return record({ state: 'blocked', blocked: { kind: 'refuted', prds }, refuted: prds });
};

describe('decideAutoClose', () => {
  it('closes when only outside waits are left', () => expect(decide({})).toEqual(CLOSED));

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
    ])('%s', (_name, over, reason) => expect(decide(over)).toEqual(refused(reason)));

    it('closes at exactly idleMs', () => expect(decide({ lastActivityAt: NOW - 30 * MIN })).toEqual(CLOSED));

    it('any missing input', () => {
      expect(decideAutoClose(undefined).close).toBe(false);
      for (const key of Object.keys(input())) {
        if (key === 'lastReopenedBy') continue; // unknown is allowed: treated as 'user'
        expect(decideAutoClose(input({ [key]: undefined })).close, key).toBe(false);
      }
    });

    it('malformed links, lists and record', () => {
      expect(decide({ links: [{ slug: 'a', fixes: [] }] })).toEqual(refused(/links/));
      expect(decide({ finished: [1] })).toEqual(refused(/finished/));
      expect(decide({ record: { state: 'verified', blocked: null, refuted: [] } })).toEqual(refused(/record/));
      expect(decide({ record: record({ state: 'blocked', blocked: { kind: 'refuted', prds: [] } }) })).toEqual(refused(/record/));
    });
  });

  describe('refuted work', () => {
    const covered = {
      record: refutedRecord('work'),
      finished: ['work', 'fix'],
      links: [link('12-fix', { fixes: ['11-work'] }), link('13-validate-live', { dependsOn: ['12-fix'] })],
    };

    it('refuses an unrepaired one', () => expect(decide({ record: refutedRecord('work') })).toEqual(refused(/work.*not repaired/)));

    it('refuses a repair that has not finished', () => expect(decide({ ...covered, finished: ['work'] })).toEqual(refused(/not repaired/)));

    it('refuses a finished repair that no waiting validator covers', () =>
      expect(decide({ ...covered, waitingValidators: ['validate-other'] })).toEqual(refused(/no waiting check covers/)));

    it('closes when a waiting validator depends on the finished repair', () => expect(decide(covered)).toEqual(CLOSED));

    it('follows dependencies through other PRDs, and survives a cycle', () =>
      expect(decide({
        ...covered,
        links: [
          link('fix', { fixes: ['work'], dependsOn: ['middle'] }),
          link('middle', { dependsOn: ['fix'] }),
          link('validate-live', { dependsOn: ['middle'] }),
        ],
      })).toEqual(CLOSED));

    it('refuses when only one of two finished repairs is covered', () =>
      expect(decide({
        ...covered,
        finished: ['work', 'fix', 'fix-2'],
        links: [...covered.links, link('fix-2', { fixes: ['work'] })],
      })).toEqual(refused(/no waiting check covers/)));

    it('refuses when one of two refuted PRDs has no repair', () =>
      expect(decide({ ...covered, record: refutedRecord('work', 'extra') })).toEqual(refused(/extra.*not repaired/)));

    it('ignores a refuted PRD that is already repaired', () =>
      expect(decide({ record: record({ refuted: [{ slug: 'work', reason: 'missed', repairedBy: ['fix'] }] }) })).toEqual(CLOSED));

    it('refuses a stopped PRD hidden behind the refuted one', () =>
      expect(decide({ ...covered, record: { ...covered.record, prds: { failed: 1, needsReview: 0, quarantined: 0 } } })).toEqual(refused(/stopped/)));
  });

  describe('unvalidated work', () => {
    const inReview = { record: record({ state: 'in_review', unvalidated: ['work'] }) };

    it('refuses when no waiting validator depends on it', () => expect(decide(inReview)).toEqual(refused(/work.*not been checked/)));

    it('closes when a waiting validator depends on it', () =>
      expect(decide({ ...inReview, links: [link('validate-live', { dependsOn: ['work'] })] })).toEqual(CLOSED));
  });

  describe('after a reopen', () => {
    const at = NOW - 90 * MIN;
    const before = at - MIN;
    const after = at + MIN;

    it.each(['user', null, undefined, 'someone'])('by %s: needs a chat turn, a digest does not count', (by) => {
      const reopened = { lastReopenedAt: at, lastReopenedBy: by };
      expect(decide({ ...reopened, lastTurnAt: before, lastDigestAt: after })).toEqual(refused(/reopened/));
      expect(decide({ ...reopened, lastTurnAt: null })).toEqual(refused(/reopened/));
      expect(decide({ ...reopened, lastTurnAt: after })).toEqual(CLOSED);
    });

    it('by the scheduler: a chat turn or a digest counts', () => {
      const reopened = { lastReopenedAt: at, lastReopenedBy: 'scheduler' };
      expect(decide({ ...reopened, lastTurnAt: before, lastDigestAt: before })).toEqual(refused(/reopened/));
      expect(decide({ ...reopened, lastTurnAt: null, lastDigestAt: null })).toEqual(refused(/reopened/));
      expect(decide({ ...reopened, lastTurnAt: before, lastDigestAt: after })).toEqual(CLOSED);
      expect(decide({ ...reopened, lastTurnAt: after })).toEqual(CLOSED);
    });
  });
});
