'use strict';

const assert = require('node:assert/strict');
const { REPORT_HANDLER_SCHEMA, parseReportResult } = require('../reportHandlerSchema.cjs');
const { PRD_WORK_TYPES } = require('../../prd/workTypeLibrary.cjs');

const prd = (over = {}) => ({
  title: 'Fix the retry clamp',
  slug: 'clamp-retry-delay',
  goal: 'Clamp the delay.',
  acceptanceCriteria: ['The delay never passes the maximum'],
  implementationNotes: 'See src/retry.cjs.',
  gate: ['timeout 120 npx vitest run src/retry.test.cjs'],
  files: ['src/retry.cjs'],
  ...over,
});
const mission = (over = {}) => ({
  outcome: 'A page that reads at a glance',
  qualities: [{ id: 'layout', name: 'Layout', guide: '5: crowded. 8: calm.', pass: 8 }],
  ...over,
});
const update = (over = {}) => ({ prd: 'add-retry', gate: ['timeout 60 npm test'], ...over });
const release = (over = {}) => ({
  validateSlug: 'validate-retry',
  accepted: 1,
  rejected: [{ finding: 'edge-case: empty list', reason: 'the criterion already names it' }],
  ...over,
});
const handled = (over = {}) => ({
  outcome: 'handled', reason: '', summary: 'Queued one fix.', prds: [], updates: [], release: null, ...over,
});
const needsChat = (over = {}) => handled({
  outcome: 'needs-chat', reason: 'The chat promised a release.', summary: 'Handed to the chat.', ...over,
});

/** The refusal text, or '' for an accepted result. */
const errorOf = (value) => {
  const r = parseReportResult(value);
  return r.ok ? '' : r.error;
};

describe('reportHandlerSchema', () => {
  it('requires every top-level key in the CLI schema', () => {
    assert.deepEqual(REPORT_HANDLER_SCHEMA.required, ['outcome', 'reason', 'summary', 'prds', 'updates', 'release']);
    assert.doesNotThrow(() => JSON.stringify(REPORT_HANDLER_SCHEMA));
  });

  it('accepts a handled result with prds, updates and release', () => {
    assert.equal(errorOf(handled({
      prds: [prd(), prd({
        slug: 'validate-retry-fix',
        acceptanceCriteria: [
          { id: 'ac-1', statement: 'Works', check: { kind: 'command', spec: 'timeout 60 npm test' } },
          { statement: 'Serves', check: { kind: 'http', spec: { url: 'http://localhost:1/x', status: 200, contains: 'ok' } } },
          { statement: 'Looks right', check: { kind: 'manual' } },
        ],
        gate: ['none'],
        dependsOn: ['clamp-retry-delay'],
        fixes: [{ prd: 'add-retry', missKind: 'behavior-wrong', reason: 'No clamp' }],
        agentType: 'validator',
        tag: 'build',
        outOfScope: ['Jitter'],
        disposition: 'new-head',
        preflight: 'timeout 5 test -f x',
        riskTools: ['Bash(gh:*)'],
      })],
      updates: [
        update({ files: ['src/a.cjs'], acceptanceCriteria: ['One'], dependsOn: ['b'] }),
        { prd: 'c', dependsOn: [] },
        { prd: 'd', dependsOn: ['c'], bodyEdits: [{ old: 'one', new: 'two' }, { old: 'gone', new: '' }] },
      ],
      release: release(),
    })), '');
  });

  it('accepts a handled result with nothing to do', () => assert.equal(errorOf(handled()), ''));

  it('returns the value it was given', () => {
    const value = handled();
    assert.equal(parseReportResult(value).value, value);
  });

  it('accepts a needs-chat result', () => assert.equal(errorOf(needsChat()), ''));

  it.each([
    ['an unknown outcome', handled({ outcome: 'done' }), /^outcome/],
    ['an empty summary', handled({ summary: ' ' }), /^summary/],
    ['needs-chat with an empty reason', needsChat({ reason: ' ' }), /^reason/],
    ['needs-chat with prds', needsChat({ prds: [prd()] }), /needs-chat/],
    ['needs-chat with updates', needsChat({ updates: [update()] }), /needs-chat/],
    ['needs-chat with a release', needsChat({ release: release() }), /needs-chat/],
    ['an update with no change', handled({ updates: [{ prd: 'a' }] }), /none of/],
    ['an update with only an empty bodyEdits', handled({ updates: [{ prd: 'a', bodyEdits: [] }] }), /bodyEdits/],
    ['an empty old text', handled({ updates: [{ prd: 'a', bodyEdits: [{ old: '', new: 'x' }] }] }), /bodyEdits\[0\]\.old/],
    ['an update with an empty gate', handled({ updates: [update({ gate: [] })] }), /gate/],
    ['an unknown disposition', handled({ prds: [prd({ disposition: 'later' })] }), /disposition/],
    ['an unknown missKind', handled({ prds: [prd({ fixes: [{ prd: 'a', missKind: 'x', reason: 'y' }] })] }), /missKind/],
    ['an unknown check kind', handled({ prds: [prd({ acceptanceCriteria: [{ statement: 'x', check: { kind: 'sql' } }] })] }), /kind/],
    ['a rejected finding with no reason', handled({ release: release({ rejected: [{ finding: 'x', reason: '' }] }) }), /reason/],
    ['a negative accepted count', handled({ release: release({ accepted: -1 }) }), /accepted/],
  ])('refuses %s', (_name, value, pattern) => assert.match(errorOf(value), pattern));

  it.each([
    ['a slug that is not kebab-case', { slug: 'Bad Slug' }, /slug/],
    ['a numbered slug', { slug: '12-x' }, /slug/],
    ['a slug reserved for the scheduler', { slug: 'fix-retry' }, /slug.*fix-/],
    ['a two-line title', { title: 'a\nb' }, /title/],
    ['an empty fixes list', { fixes: [] }, /fixes/],
    ['a fixes reason over 200 characters', { fixes: [{ prd: 'a', missKind: 'other', reason: 'x'.repeat(201) }] }, /reason/],
    ['a tag no PRD may carry', { tag: 'discussion' }, /tag/],
    ['a preflight that needs a shell', { preflight: 'a | b' }, /preflight/],
    ['a malformed risk rule', { riskTools: ['!!'] }, /riskTools/],
  ])('refuses a PRD the API would refuse: %s', (_name, over, pattern) => assert.match(errorOf(handled({ prds: [prd(over)] })), pattern));

  it('offers exactly the tags a PRD may carry, and says when to leave the tag out', () => {
    const schema = REPORT_HANDLER_SCHEMA.properties.prds.items;
    assert.deepEqual(schema.properties.tag.enum, [...PRD_WORK_TYPES]);
    assert.match(schema.properties.tag.description, /leave .*out.*documentation/i);
    assert.ok(!schema.required.includes('tag'));
  });

  it.each([...PRD_WORK_TYPES])('accepts the tag %s', (tag) => assert.equal(errorOf(handled({ prds: [prd({ tag })] })), ''));

  it('accepts a PRD without a tag', () => {
    assert.ok(!Object.hasOwn(prd(), 'tag'));
    assert.equal(errorOf(handled({ prds: [prd()] })), '');
  });

  it.each(['docs', 'discussion', '', null])('refuses the tag %j and names the allowed ones', (tag) => {
    assert.equal(errorOf(handled({ prds: [prd({ tag })] })), `prds[0].tag: not one of ${PRD_WORK_TYPES.join(', ')}`);
  });

  it('accepts a PRD with a mission brief and returns it as given', () => {
    const full = mission({
      references: ['docs/look.md'], limits: ['No new colours'], tools: ['Playwright'], craft: ['game-3d-assets'], maxRounds: 3, noGainRounds: 1,
    });
    const value = handled({ prds: [prd({ mission: mission() }), prd({ slug: 'b', mission: full })] });
    const before = structuredClone(value);
    assert.equal(errorOf(value), '');
    assert.deepEqual(value, before);
    const schema = REPORT_HANDLER_SCHEMA.properties.prds.items;
    assert.ok(!schema.required.includes('mission'));
    assert.deepEqual(Object.keys(schema.properties.mission.properties).sort(), Object.keys(full).sort());
  });

  it.each([
    ['no qualities', { outcome: 'x' }, /^prds\[0\]\.mission: qualities/],
    ['a pass mark above 10', mission({ qualities: [{ id: 'a', name: 'A', guide: 'g', pass: 11 }] }), /mission: qualities\[0\]\.pass/],
    ['an unknown key', mission({ rounds: 3 }), /mission: .*rounds/],
    ['too many rounds', mission({ maxRounds: 9 }), /mission: maxRounds/],
    ['null', null, /^prds\[0\]\.mission: /],
    ['text', 'make it nice', /^prds\[0\]\.mission: /],
  ])('refuses a malformed mission: %s', (_name, bad, pattern) => assert.match(errorOf(handled({ prds: [prd({ mission: bad })] })), pattern));

  it('refuses two PRDs with one slug', () => assert.match(errorOf(handled({ prds: [prd(), prd()] })), /duplicate slug/));

  it('refuses a dependsOn cycle inside prds', () => {
    assert.match(errorOf(handled({ prds: [prd({ slug: 'a', dependsOn: ['a'] })] })), /cycle/);
    assert.match(errorOf(handled({ prds: [prd({ slug: 'a', dependsOn: ['b'] }), prd({ slug: 'b', dependsOn: ['a'] })] })), /cycle/);
    assert.equal(errorOf(handled({ prds: [prd({ slug: 'a', dependsOn: ['b', 'landed'] }), prd({ slug: 'b' })] })), '');
  });

  it('leaves generated criterion ids of an update to the API', () => {
    assert.equal(errorOf(handled({ updates: [{ prd: 'a', acceptanceCriteria: ['B', { id: 'ac-1', statement: 'A' }] }] })), '');
    assert.match(errorOf(handled({ updates: [{ prd: 'a', acceptanceCriteria: [{ id: 'x', statement: 'A' }, { id: 'x', statement: 'B' }] }] })), /duplicate id/);
    assert.match(errorOf(handled({ updates: [{ prd: 'a', acceptanceCriteria: [] }] })), /acceptanceCriteria/);
  });

  it('refuses an update with a malformed slug or dependency', () => {
    assert.match(errorOf(handled({ updates: [update({ prd: 'a b' })] })), /slug/);
    assert.match(errorOf(handled({ updates: [{ prd: 'a', dependsOn: ['a b'] }] })), /dependsOn/);
  });

  it.each([
    ['gate', ['timeout 60 npm test']],
    ['files', ['src/a.cjs']],
    ['acceptanceCriteria', ['One']],
  ])('refuses bodyEdits together with %s', (key, value) => {
    assert.match(errorOf(handled({ updates: [{ prd: 'a', bodyEdits: [{ old: 'x', new: 'y' }], [key]: value }] })), /bodyEdits cannot/);
  });

  it.each(['outcome', 'reason', 'summary', 'prds', 'updates', 'release'])('refuses a missing top-level %s', (key) => {
    const value = handled();
    delete value[key];
    assert.match(errorOf(value), new RegExp(`missing ${key}`));
  });

  it.each(['title', 'slug', 'goal', 'acceptanceCriteria', 'implementationNotes', 'gate', 'files'])('refuses a PRD without %s', (key) => {
    const value = prd();
    delete value[key];
    assert.match(errorOf(handled({ prds: [value] })), new RegExp(`missing ${key}`));
  });

  const x = { extra: 1 };
  it.each([
    ['the result', handled(x)],
    ['a PRD', handled({ prds: [prd(x)] })],
    ['a criterion', handled({ prds: [prd({ acceptanceCriteria: [{ statement: 'a', ...x }] })] })],
    ['a check', handled({ prds: [prd({ acceptanceCriteria: [{ statement: 'a', check: { kind: 'manual', ...x } }] })] })],
    ['a check spec', handled({ prds: [prd({ acceptanceCriteria: [{ statement: 'a', check: { kind: 'file', spec: { path: 'a', ...x } } }] })] })],
    ['a fixes entry', handled({ prds: [prd({ fixes: [{ prd: 'a', missKind: 'other', reason: 'b', ...x }] })] })],
    ['an update', handled({ updates: [update(x)] })],
    ['a body edit', handled({ updates: [{ prd: 'a', bodyEdits: [{ old: 'a', new: 'b', ...x }] }] })],
    ['the release', handled({ release: release(x) })],
    ['a rejected finding', handled({ release: release({ rejected: [{ finding: 'a', reason: 'b', ...x }] }) })],
  ])('refuses an unknown key in %s', (_name, value) => assert.match(errorOf(value), /(unexpected|unknown) key(\(s\))?:? extra/));

  it('never throws', () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error('boom'); }, has() { throw new Error('boom'); } });
    for (const value of [undefined, null, 1, 'x', [], {}, hostile, handled({ prds: [null] }), handled({ updates: [null] }),
      handled({ prds: {} }), handled({ updates: 'x' }), handled({ release: [] }), handled({ release: undefined })]) {
      assert.equal(parseReportResult(value).ok, false);
    }
  });
});
