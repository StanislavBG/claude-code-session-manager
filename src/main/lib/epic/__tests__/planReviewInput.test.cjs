import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
const { buildPlanReviewInput, structuralFindings, clipObjective } = require('../planReviewInput.cjs');
const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/plan-review-defects.json'), 'utf8'));

describe('planReviewInput', () => {
  it('flags the unordered README doc PRD', () => {
    const f = structuralFindings(fx.members);
    expect(f).toEqual([expect.objectContaining({ check: 'doc-after-code', slug: '04-readme' })]);
  });

  it('flags a dependsOn outside the plan', () => {
    const f = structuralFindings([{ slug: 'a', goal: 'build', files: ['x.cjs'], dependsOn: ['ghost'] }]);
    expect(f.map((x) => x.check)).toEqual(['depends-on']);
  });

  it('builds the input with the criteria text and member details', () => {
    const input = buildPlanReviewInput({ ...fx, cwd: '/p', round: 1 });
    expect(input).toMatchObject({
      slug: 'plan-review-validate-launcher', agentType: 'plan-reviewer', tag: 'build',
      gate: ['none'], sourcePromptId: 'epic-fixture',
    });
    // The structured output is the only deliverable: no artifact, no file, no record criterion.
    expect(input.files).toBeUndefined();
    expect(input.deliverable).toBeUndefined();
    expect(input.artifactPaths).toBeUndefined();
    expect(input.acceptanceCriteria).toEqual([
      ...fx.members.map((m) => `Review ${m.slug}`),
      'Return the review as the structured output object only; write no file — the scheduler saves the record (01-validate-launcher.plan-review.json) from it',
    ]);
    expect(JSON.stringify(input)).not.toContain('.plan-review.md');
    expect(JSON.stringify(input)).not.toContain('Record written at');
    expect(input.implementationNotes).toContain('Deliverable: the structured output object (PLAN_REVIEW_SCHEMA) only. Write no file; the scheduler saves the review.');
    const n = input.implementationNotes;
    expect(n).toContain(fx.epicGoal);
    expect(n).toContain('Base: abc1234');
    expect(n).toContain('Structural pre-check:');
    for (const m of fx.members) {
      expect(n).toContain(m.slug);
      expect(n).toContain(m.prdPath);
      for (const c of m.acceptanceCriteria) expect(n).toContain(c);
    }
    expect(input.acceptanceCriteria).toContain('Review 03-launch-demo');
    expect(input.disposition).toBe('new-head');
    expect(input.dependsOn).toBeUndefined();
    expect(buildPlanReviewInput({ ...fx, cwd: '/p', round: 2 }).disposition).toBe('new-head');
    expect(buildPlanReviewInput({ ...fx, cwd: '/p', round: 2 }).slug).toBe('plan-review-validate-launcher-r2');
  });

  it('mission names the checks covering (a) and (b)', () => {
    const p = fs.readFileSync(path.join(__dirname, '../../../../seed/missions/plan-reviewer.md'), 'utf8');
    expect(p).toContain('vacuous-by-sibling');
    expect(p).toContain('failure-path');
  });
});

describe('clipObjective', () => {
  const src = { indexPath: '/ops/prompt-sessions/index.json', epicId: 'e1', personaPath: '/p/bilko-ceo.md' };
  it('cuts a persona-like prompt on a whole line with a full marker', () => {
    const lines = [];
    for (let i = 0; lines.join('\n').length < 2500; i++) lines.push(`- rule ${i}: call \`feedback_open_session\` every time it applies.`);
    const r = clipObjective(lines.join('\n'), 2000, src);
    expect(r.cut).toBe(true);
    const [body, marker] = [r.text.slice(0, r.shown), r.text.slice(r.shown + 1)];
    expect(lines).toContain(body.split('\n').pop());
    expect(marker).toBe(`[Epic opening prompt cut at ${r.shown} of ${r.total} characters. Full text: /ops/prompt-sessions/index.json sessions["e1"].openingPrompt; persona: /p/bilko-ceo.md]`);
  });
  it('leaves an under-cap prompt unchanged', () => {
    expect(clipObjective('short', 2000, src)).toEqual({ text: 'short', cut: false, shown: 5, total: 5 });
  });
  it('falls back to sentence or word boundary on one long line', () => {
    const line = 'word '.repeat(600);
    const r = clipObjective(line, 2000, src);
    expect(r.text.slice(0, r.shown).endsWith('word')).toBe(true);
    const s = clipObjective('Abc def. '.repeat(340), 2000, src);
    expect(s.text.slice(0, s.shown).endsWith('.')).toBe(true);
  });
  it('omits persona clause without personaPath', () => {
    const r = clipObjective('x '.repeat(2000), 2000, { indexPath: '/i.json', epicId: 'e' });
    expect(r.text).not.toContain('persona:');
    expect(r.text.endsWith('.openingPrompt]')).toBe(true);
  });
  it('keeps at least cap/2 after a short sentence then a long line', () => {
    const r = clipObjective('Hi.\n' + 'a b '.repeat(1000), 2000, src);
    expect(r.shown).toBeGreaterThanOrEqual(1000);
  });
  it('drops a hard-wrapped bullet straddling the cap whole', () => {
    const head = 'Intro paragraph.\n\n' + '- '.padEnd(1700, 'x') + ' end.\n';
    const bullet = '- start of a long rule that wraps\n  across several lines and keeps going\n  ' + 'y'.repeat(600) + '\n';
    const r = clipObjective(head + bullet, 2000, src);
    expect(r.text.slice(0, r.shown)).toBe(head.trimEnd());
  });
  it('never prints undefined when sources are missing', () => {
    const r = clipObjective('z '.repeat(2000), 2000, {});
    expect(r.text).not.toContain('undefined');
    expect(r.text.endsWith(`[Epic opening prompt cut at ${r.shown} of 4000 characters]`)).toBe(true);
  });
  it('uses label and storedOrderNote in the marker', () => {
    const r = clipObjective('x '.repeat(2000), 2000, { indexPath: '/i.json', epicId: 'e', label: 'Epic objective (M)', storedOrderNote: ' (stored X)' });
    expect(r.text.endsWith(`[Epic objective (M) cut at ${r.shown} of 4000 characters. Full text: /i.json sessions["e"].openingPrompt (stored X)]`)).toBe(true);
  });
  it('keeps the old marker exactly without label or note', () => {
    const r = clipObjective('x '.repeat(2000), 2000, { indexPath: '/i.json', epicId: 'e' });
    expect(r.text.endsWith(`[Epic opening prompt cut at ${r.shown} of 4000 characters. Full text: /i.json sessions["e"].openingPrompt]`)).toBe(true);
  });
});
