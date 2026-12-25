'use strict';

/**
 * planReviewInput.cjs — pure builder for the scheduler_create_prd input of one
 * plan-review job (agentType plan-reviewer), plus a deterministic structural
 * pre-check whose findings go into the job's notes. Pure: no fs, no child_process.
 */

const { bareSlug } = require('../prd/depSlugResolve.cjs');

const MISSION_LINE = 'Work as the plan-reviewer mission — the procedure is your system prompt.';

/** @param {any} m */
function isDocMember(m) {
  const goal = typeof m.goal === 'string' ? m.goal.trim().toLowerCase() : '';
  if (goal.startsWith('doc')) return true;
  const files = Array.isArray(m.files) ? m.files : [];
  return files.length > 0 && files.every((f) => typeof f === 'string' && /\.md$/i.test(f));
}

/**
 * @param {Array<any>} members
 * @returns {Array<{ check: string, slug: string, detail: string }>}
 */
function structuralFindings(members) {
  const list = Array.isArray(members) ? members : [];
  const bySlug = new Map(list.map((m) => [bareSlug(m.slug), m]));
  const findings = [];

  /** @param {any} start */
  const reachesNonDoc = (start) => {
    const seen = new Set();
    const stack = [...(start.dependsOn || [])];
    while (stack.length) {
      const b = bareSlug(stack.pop());
      if (seen.has(b)) continue;
      seen.add(b);
      const m = bySlug.get(b);
      if (!m) continue;
      if (!isDocMember(m)) return true;
      stack.push(...(m.dependsOn || []));
    }
    return false;
  };

  for (const m of list) {
    if (isDocMember(m) && !reachesNonDoc(m)) {
      findings.push({
        check: 'doc-after-code',
        slug: m.slug,
        detail: `doc PRD ${m.slug} does not depend (transitively) on any code PRD in the plan`,
      });
    }
    for (const d of m.dependsOn || []) {
      if (!bySlug.has(bareSlug(d))) {
        findings.push({
          check: 'depends-on',
          slug: m.slug,
          detail: `${m.slug} dependsOn ${d}, which is not in the plan`,
        });
      }
    }
  }
  return findings;
}

/**
 * @param {{ epicId: string, cwd: string, epicGoal?: string, validateSlug: string,
 *           members: Array<any>, baseSha?: string | null, round?: number }} args
 */
function buildPlanReviewInput({ epicId, cwd, epicGoal, validateSlug, members, baseSha, round }) {
  const list = Array.isArray(members) ? members : [];
  const bare = bareSlug(validateSlug);
  const slug = `plan-review-${bare}${round && round >= 2 ? `-r${round}` : ''}`;
  const acceptanceCriteria = list.map((m) => `Review ${m.slug}`);
  acceptanceCriteria.push(`Return the review as the structured output object only; write no file — the scheduler saves the record (${validateSlug}.plan-review.json) from it`);

  const lines = [
    MISSION_LINE,
    `Epic goal: ${epicGoal || 'unknown'}`,
    baseSha ? `Base: ${baseSha}` : 'Base: unknown',
    'Deliverable: the structured output object (PLAN_REVIEW_SCHEMA) only. Write no file; the scheduler saves the review.',
    '',
    'Plan members:',
  ];
  for (const m of list) {
    lines.push(
      `- ${m.slug}${m.title ? ` — ${m.title}` : ''}`,
      `  PRD file: ${m.prdPath}`,
      `  Goal: ${m.goal || ''}`,
      '  Acceptance criteria:',
      ...(m.acceptanceCriteria || []).map((c) => `    - ${c}`),
      `  Files: ${(m.files || []).join(', ') || '(none)'}`,
      `  Gate: ${(m.gate || []).join(' ; ') || '(none)'}`,
      `  dependsOn: ${(m.dependsOn || []).join(', ') || '(none)'}`,
    );
  }
  const findings = structuralFindings(list);
  lines.push('', 'Structural pre-check:');
  if (findings.length === 0) lines.push('- no findings');
  for (const f of findings) lines.push(`- [${f.check}] ${f.detail}`);
  lines.push('', 'Created automatically by the scheduler; no human or planner wrote this PRD.');

  return {
    title: `Plan review: ${bare}${round && round >= 2 ? ` (round ${round})` : ''}`,
    slug,
    goal: `review. Independent review of this Epic's plan before its PRDs dispatch: ${list.map((m) => m.slug).join(', ')}.`,
    acceptanceCriteria,
    implementationNotes: lines.join('\n'),
    outOfScope: ['Editing product code', 'Queuing fix PRDs'],
    gate: ['none'],
    // No `files`: the reviewer edits nothing (validateFiles refuses an empty list).
    agentType: 'plan-reviewer',
    tag: 'build',
    sourcePromptId: epicId,
    // The plan's own PRDs are incomplete; without a disposition prdCreate refuses.
    disposition: 'new-head',
    cwd,
  };
}

/**
 * Reads back what buildPlanReviewInput wrote: the reviewed slugs and the
 * validate slug, from a rendered review PRD. Only the first
 * `# Acceptance criteria` section counts; the notes carry the user's own text.
 * Never throws.
 * @param {unknown} text
 * @returns {{ validateSlug: string | null, members: string[] }}
 */
function planReviewScopeFromPrd(text) {
  const lines = typeof text === 'string' ? text.split(/\r?\n/) : [];
  const start = lines.findIndex((l) => /^# Acceptance criteria\s*$/i.test(l));
  /** @type {string[]} */
  const criteria = [];
  for (let i = start + 1; start >= 0 && i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) {
    const item = /^- \[[ xX]\] (?:ac-\d+: )?(.*)$/.exec(lines[i]);
    if (item) criteria.push(item[1].trim());
  }
  /** @type {Set<string>} */
  const members = new Set();
  for (const c of criteria) {
    const m = /^Review ([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(c);
    if (m) members.add(m[1]);
  }
  const record = /\(([A-Za-z0-9][A-Za-z0-9._-]*)\.plan-review\.json\)/.exec(criteria[criteria.length - 1] || '');
  return { validateSlug: record ? record[1] : null, members: [...members] };
}

/**
 * Shorten an Epic's opening prompt to at most `cap` characters at a block,
 * line, sentence or word boundary (searched in [cap/2, cap]), appending a
 * visible marker line naming where the full text lives.
 * @param {string} text
 * @param {number} cap
 * @param {{ indexPath?: string, epicId?: string, personaPath?: string | null, label?: string, storedOrderNote?: string }} [sources]
 * @returns {{ text: string, cut: boolean, shown: number, total: number }}
 */
function clipObjective(text, cap, sources = {}) {
  const src = String(text == null ? '' : text);
  const total = src.length;
  if (total <= cap) return { text: src, cut: false, shown: total, total };
  const lo = Math.ceil(cap / 2);
  /** @param {(i: number) => boolean} ok */
  const lastIn = (ok) => { for (let i = cap; i >= lo; i--) if (ok(i)) return i; return -1; };
  const blockEnd = (/** @type {number} */ i) => {
    if (src[i] !== '\n') return false;
    if (/[.!?]\s*$/.test(src.slice(src.lastIndexOf('\n', i - 1) + 1, i))) return true;
    const nl = src.indexOf('\n', i + 1);
    const next = src.slice(i + 1, nl === -1 ? total : nl);
    return /^\s*$/.test(next) || /^\s*([-*+]\s|\d+[.)]\s|#)/.test(next);
  };
  let end = lastIn(blockEnd);
  if (end < 0) end = lastIn((i) => src[i] === '\n');
  if (end < 0) { const j = lastIn((i) => i > 0 && /[.!?]/.test(src[i - 1]) && /\s/.test(src[i] || '')); end = j; }
  if (end < 0) end = lastIn((i) => /\s/.test(src[i] || ''));
  if (end < 0) end = cap;
  const kept = src.slice(0, end).trimEnd();
  const shown = kept.length;
  let marker = `[${sources.label || 'Epic opening prompt'} cut at ${shown} of ${total} characters`;
  if (sources.indexPath && sources.epicId) marker += `. Full text: ${sources.indexPath} sessions["${sources.epicId}"].openingPrompt${sources.storedOrderNote || ''}`;
  if (sources.personaPath) marker += `; agent file: ${sources.personaPath}`;
  marker += ']';
  return { text: `${kept}\n${marker}`, cut: true, shown, total };
}

module.exports = { buildPlanReviewInput, planReviewScopeFromPrd, structuralFindings, clipObjective };
