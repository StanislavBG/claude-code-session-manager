'use strict';

const assert = require('node:assert/strict');
const { PLAN_REVIEW_SCHEMA, PLAN_REVIEW_CHECKS, parsePlanReview, isAllOk, planReviewSchemaFor } = require('../planReviewSchema.cjs');

const finding = (over = {}) => ({ severity: 'Important', check: 'edge-case', text: 'x', ...over });
const okPrd = (prd) => ({ prd, decision: 'ok', findings: [] });
const review = (over = {}) => ({ prds: [okPrd('a'), okPrd('b')], planFindings: [], ...over });
const expected = ['a', 'b'];

describe('planReviewSchema', () => {
  it('exports the 9 checks and a schema', () => {
    assert.equal(PLAN_REVIEW_CHECKS.length, 9);
    assert.deepEqual(PLAN_REVIEW_SCHEMA.required, ['prds', 'planFindings']);
  });

  it('accepts a valid review', () => {
    const r = parsePlanReview(
      review({ prds: [okPrd('a'), { prd: 'b', decision: 'amend', findings: [finding({ suggestedEdit: 'e', field: 'f' })] }] }),
      { expected },
    );
    assert.equal(r.ok, true);
  });

  it('accepts a shape-fit finding on a PRD and on the plan', () => {
    const f = finding({ check: 'shape-fit' });
    const r = parsePlanReview(
      review({ prds: [okPrd('a'), { prd: 'b', decision: 'amend', findings: [f] }], planFindings: [f] }),
      { expected },
    );
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.prds[1].findings, [f]);
  });

  it('refuses a missing slug', () => {
    const r = parsePlanReview(review({ prds: [okPrd('a')] }), { expected });
    assert.equal(r.ok, false);
    assert.match(r.error, /missing b/);
  });

  it('refuses an extra slug', () => {
    const r = parsePlanReview(review({ prds: [okPrd('a'), okPrd('b'), okPrd('c')] }), { expected });
    assert.equal(r.ok, false);
    assert.match(r.error, /unexpected c/);
  });

  it('dropExtra keeps the remaining PRDs and names the dropped slug', () => {
    const r = parsePlanReview(review({ prds: [okPrd('a'), okPrd('b'), okPrd('c')] }), { expected, dropExtra: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.value.prds.map((p) => p.prd), ['a', 'b']);
    assert.deepEqual(r.dropped, ['c']);
  });

  it('dropExtra returns the full dropped entries in input order', () => {
    const z = { prd: 'z', decision: 'amend', findings: [finding({ suggestedEdit: 'e', field: 'f' })] };
    const input = review({ prds: [z, okPrd('a'), okPrd('c'), okPrd('b')] });
    const before = JSON.stringify(input);
    const r = parsePlanReview(input, { expected, dropExtra: true });
    assert.deepEqual(r.droppedPrds, [z, okPrd('c')]);
    assert.deepEqual(r.dropped, ['z', 'c']);
    assert.deepEqual(r.value.prds.map((p) => p.prd), ['a', 'b']);
    assert.equal(JSON.stringify(input), before);
  });

  it('has no droppedPrds when nothing is dropped', () => {
    assert.deepEqual(parsePlanReview(review(), { expected, dropExtra: true }), { ok: true, value: review() });
  });

  it('dropExtra still refuses a missing slug', () => {
    const r = parsePlanReview(review({ prds: [okPrd('a'), okPrd('c')] }), { expected, dropExtra: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /missing b/);
  });

  it('refuses an unknown decision', () => {
    const r = parsePlanReview(review({ prds: [{ prd: 'a', decision: 'maybe', findings: [] }, okPrd('b')] }), { expected });
    assert.equal(r.ok, false);
    assert.match(r.error, /decision/);
  });

  it('refuses an unknown check', () => {
    const r = parsePlanReview(
      review({ prds: [{ prd: 'a', decision: 'amend', findings: [finding({ check: 'nope' })] }, okPrd('b')] }),
      { expected },
    );
    assert.equal(r.ok, false);
    assert.match(r.error, /check/);
  });

  it('refuses an unknown severity', () => {
    const r = parsePlanReview(review({ planFindings: [finding({ severity: 'Huge' })] }), { expected });
    assert.equal(r.ok, false);
    assert.match(r.error, /severity/);
  });

  it('refuses amend and block with zero findings', () => {
    for (const decision of ['amend', 'block']) {
      const r = parsePlanReview(review({ prds: [{ prd: 'a', decision, findings: [] }, okPrd('b')] }), { expected });
      assert.equal(r.ok, false);
      assert.match(r.error, /needs at least one finding/);
    }
  });

  it('refuses unknown top-level keys', () => {
    const r = parsePlanReview({ ...review(), extra: 1 }, { expected });
    assert.equal(r.ok, false);
    assert.match(r.error, /unexpected key extra/);
  });

  it('refuses a non-object', () => {
    assert.equal(parsePlanReview(null).ok, false);
  });

  it('isAllOk true only when all ok and no planFindings', () => {
    assert.equal(isAllOk(review()), true);
    assert.equal(isAllOk(review({ planFindings: [finding()] })), false);
    assert.equal(isAllOk(review({ prds: [okPrd('a'), { prd: 'b', decision: 'block', findings: [finding()] }] })), false);
  });

  it('planReviewSchemaFor pins prd slugs to the members and one entry per member', () => {
    const before = JSON.stringify(PLAN_REVIEW_SCHEMA);
    const members = ['a', 'b'];
    const s = planReviewSchemaFor(members);
    assert.deepEqual(s.properties.prds.items.properties.prd, { type: 'string', enum: ['a', 'b'] });
    assert.equal(s.properties.prds.minItems, 2);
    assert.equal(s.properties.prds.maxItems, 2);
    members.push('c');
    assert.deepEqual(s.properties.prds.items.properties.prd.enum, ['a', 'b']);
    assert.equal(JSON.stringify(PLAN_REVIEW_SCHEMA), before);
    assert.notEqual(s, PLAN_REVIEW_SCHEMA);
    assert.deepEqual(s.properties.planFindings, PLAN_REVIEW_SCHEMA.properties.planFindings);
  });

  it('planReviewSchemaFor returns the base schema for an empty or missing list', () => {
    assert.equal(planReviewSchemaFor([]), PLAN_REVIEW_SCHEMA);
    assert.equal(planReviewSchemaFor(undefined), PLAN_REVIEW_SCHEMA);
    assert.equal(planReviewSchemaFor(null), PLAN_REVIEW_SCHEMA);
  });
});
