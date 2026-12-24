'use strict';

// Run: timeout 300 npx vitest run src/main/__tests__/scheduler-plan-review-spawn.test.cjs

import { describe, it, expect } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sched = require('../scheduler.cjs');
const { PLAN_REVIEW_SCHEMA } = require('../lib/scheduler/planReviewSchema.cjs');
const { reviewerModelFor } = require('../scheduler/planReviewHold.cjs');

describe('plan-reviewer spawn args', () => {
  it('passes --json-schema PLAN_REVIEW_SCHEMA and a --model different from the planner', () => {
    const model = reviewerModelFor('sonnet', 'sonnet');
    const args = sched.buildClaudeSpawnArgs({
      model, effort: null, sessionId: 's1', resume: false, systemPrompt: 'x',
      toolScope: null, jsonSchema: PLAN_REVIEW_SCHEMA,
    });
    expect(args[args.indexOf('--model') + 1]).toBe('opus');
    expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(PLAN_REVIEW_SCHEMA));
  });

  it('finishProtocolFlagsFor takes isArtifactOnly from the PRD only; buildFinishProtocol reviewer finish text has the reviewer line, not the artifact line', () => {
    const { FINISH_PLAN_REVIEWER_LINE, FINISH_ARTIFACT_ONLY_VERDICT_LINE, FINISH_PLAN_REVIEWER_COMMIT_LINE } = sched;
    expect(sched.finishProtocolFlagsFor({ agentType: 'plan-reviewer' }, false)).toEqual({ isArtifactOnly: false, isValidator: false, isPlanReviewer: true });
    expect(sched.finishProtocolFlagsFor({ agentType: 'plan-reviewer' }, true).isArtifactOnly).toBe(true);
    const text = sched.buildFinishProtocol({ reviewInRun: false, isFixPlan: false, isArtifactOnly: false, isValidator: false, isPlanReviewer: true });
    expect(text).toContain(FINISH_PLAN_REVIEWER_LINE.trim());
    expect(text).not.toContain(FINISH_ARTIFACT_ONLY_VERDICT_LINE.trim());
    expect(text).not.toContain('deliverable: artifact');
    expect(text).toContain(FINISH_PLAN_REVIEWER_COMMIT_LINE.trim());
    const plain = sched.buildFinishProtocol({ reviewInRun: false });
    expect(plain).not.toContain(FINISH_PLAN_REVIEWER_COMMIT_LINE.trim());
  });

  it('planReviewSchemaForJob pins the prd enum to the plan member slugs', () => {
    const rows = [
      { slug: '100-a', cwd: '/p', status: 'pending', dependsOn: [] },
      { slug: '101-b', cwd: '/p', status: 'pending', dependsOn: ['100-a'] },
      { slug: '102-validate-x', cwd: '/p', agentType: 'validator', planReview: 'required', dependsOn: ['101-b'] },
      { slug: '103-plan-review-validate-x', cwd: '/p', agentType: 'plan-reviewer', status: 'running' },
    ];
    const job = rows[3];
    const resolved = sched.resolvePlanReviewTarget(job, rows);
    expect(resolved.validator.slug).toBe('102-validate-x');
    expect(resolved.round).toBe(1);
    expect(resolved.members.map((r) => r.slug).sort()).toEqual(['100-a', '101-b']);
    const schema = sched.planReviewSchemaForJob(job, rows);
    expect([...schema.properties.prds.items.properties.prd.enum].sort()).toEqual(['100-a', '101-b']);
    expect(schema.properties.prds.minItems).toBe(2);
    expect(schema.properties.prds.maxItems).toBe(2);
    const args = sched.buildClaudeSpawnArgs({
      model: 'opus', effort: null, sessionId: 's1', resume: false, systemPrompt: 'x',
      toolScope: null, jsonSchema: schema,
    });
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1]).properties.prds.items.properties.prd.enum.sort()).toEqual(['100-a', '101-b']);
  });

  it('planReviewSchemaForJob falls back to PLAN_REVIEW_SCHEMA with no validator row', () => {
    const job = { slug: '9-plan-review-validate-gone-r2', cwd: '/p', agentType: 'plan-reviewer' };
    expect(sched.resolvePlanReviewTarget(job, [job])).toBe(null);
    expect(sched.planReviewSchemaForJob(job, [job])).toBe(PLAN_REVIEW_SCHEMA);
  });

  describe('members read from the job PRD', () => {
    const job = { slug: '103-plan-review-validate-x', cwd: '/p', agentType: 'plan-reviewer', status: 'running' };
    const rows = [
      { slug: '101-b', cwd: '/p', status: 'pending', dependsOn: ['100-a'] },
      { slug: '104-new', cwd: '/p', status: 'pending' },
      { slug: '102-validate-x', cwd: '/p', agentType: 'validator', planReview: 'required', dependsOn: ['101-b', '104-new'] },
      job,
    ];
    const enumOf = (schema) => [...schema.properties.prds.items.properties.prd.enum].sort();

    it('allows exactly the union of live members and PRD slugs', () => {
      const schema = sched.planReviewSchemaForJob(job, rows, ['100-a', '101-b']);
      expect(enumOf(schema)).toEqual(['100-a', '101-b', '104-new']);
      expect(schema.properties.prds.minItems).toBe(3);
    });

    it('narrows to the PRD members when no validator row resolves', () => {
      expect(enumOf(sched.planReviewSchemaForJob(job, [job], ['100-a', '101-b']))).toEqual(['100-a', '101-b']);
    });

    it('planReviewSchemaForSpawn reads the PRD file; an unreadable one adds nothing', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-spawn-'));
      try {
        const file = path.join(dir, 'prd.md');
        fs.writeFileSync(file, '# Acceptance criteria\n\n- [ ] ac-1: Review 100-a\n- [ ] ac-2: Review 101-b\n\n# Gate\n');
        expect(enumOf(await sched.planReviewSchemaForSpawn(job, rows, file))).toEqual(['100-a', '101-b', '104-new']);
        expect(enumOf(await sched.planReviewSchemaForSpawn(job, rows, path.join(dir, 'gone.md')))).toEqual(['101-b', '104-new']);
        expect(enumOf(await sched.planReviewSchemaForSpawn(job, rows, null))).toEqual(['101-b', '104-new']);
        // A resumed job has no prdPath: the PRD is found by slug in its Epic folder.
        const prds = path.join(dir, 'session-manager-operations', 'scheduler', 'epics', 'abc123', 'prds');
        fs.mkdirSync(prds, { recursive: true });
        fs.copyFileSync(file, path.join(prds, `${job.slug}.md`));
        const resumed = { ...job, cwd: dir, epicId: 'abc123' };
        expect(enumOf(await sched.planReviewSchemaForSpawn(resumed, [resumed], null))).toEqual(['100-a', '101-b']);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('two Sessions with a plan of the same bare name', () => {
    const row = (slug, sourcePromptId, over = {}) => ({ slug, cwd: '/p', status: 'pending', sourcePromptId, ...over });
    const validate = (slug, sourcePromptId, dependsOn) => row(slug, sourcePromptId, { agentType: 'validator', planReview: 'required', dependsOn });
    const rowsFor = (sessionA) => [
      row('10-a-x', sessionA), row('11-b-x', sessionA), validate('13-validate', sessionA, ['10-a-x', '11-b-x']),
      row('20-a-y', 'sess-b'), row('21-b-y', 'sess-b'), validate('23-validate', 'sess-b', ['20-a-y', '21-b-y']),
    ];
    const job = row('24-plan-review-validate', 'sess-b', { agentType: 'plan-reviewer', status: 'running' });
    const enumOf = (schema) => [...schema.properties.prds.items.properties.prd.enum].sort();

    it("allows only the job's own Session's members", () => {
      expect(enumOf(sched.planReviewSchemaForJob(job, rowsFor('sess-a')))).toEqual(['20-a-y', '21-b-y']);
    });

    it('planReviewSchemaForSpawn uses epicId when the job has no sourcePromptId', async () => {
      const bare = { ...job, sourcePromptId: undefined, epicId: 'sess-b' };
      expect(enumOf(await sched.planReviewSchemaForSpawn(bare, rowsFor('sess-a'), '/nonexistent/prd.md'))).toEqual(['20-a-y', '21-b-y']);
    });

    it('a row of the same Session wins over a row that carries none', () => {
      expect(sched.resolvePlanReviewTarget(job, rowsFor(undefined)).validator.slug).toBe('23-validate');
    });

    it("never resolves another Session's row, but a side without an id matches by bare slug", () => {
      const onlyA = rowsFor('sess-a').slice(0, 3);
      expect(sched.resolvePlanReviewTarget(job, onlyA)).toBe(null);
      expect(sched.resolvePlanReviewTarget({ ...job, sourcePromptId: undefined }, onlyA).validator.slug).toBe('13-validate');
      expect(sched.resolvePlanReviewTarget(job, rowsFor(undefined).slice(0, 3)).validator.slug).toBe('13-validate');
    });
  });
});
