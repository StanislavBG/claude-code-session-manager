'use strict';

// Run: timeout 200 npx vitest run src/main/__tests__/scheduler-report-handler-spawn.test.cjs

import { describe, it, expect } from 'vitest';
const sched = require('../scheduler.cjs');
const { REPORT_HANDLER_SCHEMA } = require('../lib/epic/reportHandlerSchema.cjs');
const { VALIDATOR_VERDICT_SCHEMA } = require('../lib/scheduler/validatorVerdictSchema.cjs');
const { COMPLETED_EQUIVALENT_VERDICTS } = require('../lib/scheduler/terminalRunOutcome.cjs');

const flags = (agentType) => sched.finishProtocolFlagsFor({ agentType }, false);

describe('report-handler finish protocol', () => {
  for (const reviewInRun of [true, false]) {
    it(`reviewInRun=${reviewInRun}: skip the commit, object is the deliverable, no review step`, () => {
      const text = sched.buildFinishProtocol({ reviewInRun, ...flags('report-handler') });
      expect(text).toContain(sched.FINISH_REPORT_HANDLER_COMMIT_LINE);
      expect(text).toContain('Skip the commit');
      expect(text).toContain(sched.FINISH_REPORT_HANDLER_LINE);
      expect(text).toContain('structured output object');
      expect(text).not.toMatch(/code-review|security-review|CODE REVIEW|SECURITY REVIEW|\d\. REVIEW/);
      expect(text).not.toContain('PLAN REVIEWER');
      expect(text).toMatch(/^1\. VERIFY/m);
      expect(text).toMatch(/^2\. COMMIT/m);
      expect(text).toMatch(/^3\. VERDICT LINE/m);
      expect(text).toContain('not only step 1.');
      expect(text).toContain('the commit from step 2 landed');
    });

    it(`reviewInRun=${reviewInRun}: other job kinds get no report-handler text and keep their review step`, () => {
      for (const agentType of ['dev-lead', 'validator', 'plan-reviewer', undefined]) {
        const text = sched.buildFinishProtocol({ reviewInRun, ...flags(agentType) });
        expect(text).not.toContain('REPORT HANDLER');
        expect(text).toMatch(reviewInRun ? /^1\. CODE REVIEW/m : /^1\. REVIEW/m);
      }
      expect(sched.buildFinishProtocol({ reviewInRun, ...flags('dev-lead') })).toBe(sched.buildFinishProtocol({ reviewInRun }));
    });
  }
});

describe('jobJsonSchemaFor', () => {
  it('picks the schema by agentType', () => {
    const planSchema = { type: 'object' };
    expect(sched.jobJsonSchemaFor('report-handler', null)).toBe(REPORT_HANDLER_SCHEMA);
    expect(sched.jobJsonSchemaFor('validator', null)).toBe(VALIDATOR_VERDICT_SCHEMA);
    expect(sched.jobJsonSchemaFor('plan-reviewer', planSchema)).toBe(planSchema);
    expect(sched.jobJsonSchemaFor('dev-lead', null)).toBe(null);
    expect(sched.jobJsonSchemaFor(undefined, null)).toBe(null);
  });

  it('reaches argv as --json-schema', () => {
    const args = sched.buildClaudeSpawnArgs({
      model: 'opus', effort: null, sessionId: 's1', resume: false, systemPrompt: 'x',
      toolScope: null, jsonSchema: sched.jobJsonSchemaFor('report-handler', null),
    });
    expect(args[args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(REPORT_HANDLER_SCHEMA));
  });
});

it('the report-handler verdict is completed-equivalent', () => {
  expect(COMPLETED_EQUIVALENT_VERDICTS.has('pass_no_commit_report_handler')).toBe(true);
});
