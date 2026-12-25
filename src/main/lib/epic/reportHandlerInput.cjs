'use strict';

/**
 * reportHandlerInput.cjs — pure builder for the scheduler_create_prd input of
 * one report-handler job: a fresh headless run that handles one automatic
 * report instead of waking the Epic's whole chat. The job never sees that chat,
 * so its notes carry all it needs. Pure apart from opsPath's lookup of the
 * project root: no fs, no child_process.
 */

const { opsPath } = require('../opsOwnership.cjs');

const REPORT_KINDS = ['settled', 'reviewed', 'reply'];
const SLUG_RE = new RegExp(`^(?:\\d+-)?report-(?:${REPORT_KINDS.join('|')})-\\d{17}$`);

const MISSION_LINE = 'Work as the report-handler mission — the procedure is your system prompt.';
const REPORT_START = '<<< REPORT >>>';
const REPORT_END = '<<< END OF REPORT >>>';

/** True for a slug buildReportHandlerInput makes, with or without a leading `NN-` prefix. */
function isReportHandlerSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

/**
 * Prefix every line with '> ', so no line can open a heading, a gate fence or a
 * marker line. U+2028/U+2029 count as line ends too: `^` in a /m regex, which
 * is how definitionOfDone finds the gate fence, matches after them.
 * @param {unknown} text
 * @param {string} [empty] written when the text is blank
 */
function quoteLines(text, empty = '(empty)') {
  const src = typeof text === 'string' && text.trim() ? text : empty;
  return src.split(/\r\n|[\r\n\u2028\u2029]/).map((line) => `> ${line}`).join('\n');
}

/**
 * Absolute folder in the project's ops root; the relative form when the root is refused.
 * @param {string} cwd
 * @param {string[]} segments
 */
function opsFolder(cwd, ...segments) {
  try {
    return opsPath(cwd, ...segments);
  } catch {
    return `session-manager-operations/${segments.join('/')}/`;
  }
}

/**
 * @param {{ epicId: string, cwd: string, kind: 'settled'|'reviewed'|'reply', report: string,
 *           epicGoal?: string | null, contextDigest?: string | null, baseSha?: string | null,
 *           afterSlug?: string | null, now: number | Date | string }} args
 *   `afterSlug`: the job of an earlier report of the same chat, still to finish first.
 */
function buildReportHandlerInput({ epicId, cwd, kind, report, epicGoal, contextDigest, baseSha, afterSlug, now }) {
  if (!REPORT_KINDS.includes(kind)) {
    throw new Error(`buildReportHandlerInput: kind must be one of ${REPORT_KINDS.join(', ')}, got ${JSON.stringify(kind)}`);
  }
  const stamp = new Date(now).toISOString().replace(/\D/g, '').slice(0, 17);

  const lines = [
    MISSION_LINE,
    'You do not see the Epic\'s chat. All you need from it is below; lines that start with "> " are quoted text.',
    `Epic: ${epicId}`,
    `Report kind: ${kind}`,
    `Base: ${baseSha || 'unknown'}`,
    `Plan records: ${opsFolder(cwd, 'plan-records', epicId)}`,
  ];
  if (afterSlug) {
    lines.push(
      `Earlier report: ${afterSlug} is an earlier report of this same chat and was handled first. Its PRDs are in the Epic's prds folder, ${opsFolder(cwd, 'scheduler', 'epics', epicId, 'prds')}. Read them before you decide. Queue nothing it already queued.`,
    );
  }
  lines.push(
    '',
    'Epic goal:',
    quoteLines(epicGoal, '(unknown)'),
    '',
    'Recent turns of the chat:',
    quoteLines(contextDigest, '(none)'),
    '',
    'The report:',
    REPORT_START,
    quoteLines(report),
    REPORT_END,
    '',
    'Created automatically by the scheduler; no human or planner wrote this PRD.',
  );

  return {
    title: `Handle report: ${kind} (${stamp})`,
    slug: `report-${kind}-${stamp}`,
    goal: `review. Handle one automatic report (${kind}) for this Epic, so its chat does not have to wake. The report and its context are in the implementation notes.`,
    acceptanceCriteria: [
      'The decision on the report is returned as the structured result object',
      'No file is written, changed or committed',
    ],
    implementationNotes: lines.join('\n'),
    outOfScope: ['Editing any file', 'Creating or updating PRDs directly: the scheduler applies the result object'],
    gate: ['none'],
    // No `files`: the handler edits nothing (validateFiles refuses an empty list).
    agentType: 'report-handler',
    tag: 'build',
    sourcePromptId: epicId,
    // Exactly one of the two: with neither, prdCreate refuses while the Epic has incomplete PRDs.
    ...(afterSlug ? { dependsOn: [afterSlug] } : { disposition: 'new-head' }),
    cwd,
  };
}

module.exports = { buildReportHandlerInput, isReportHandlerSlug };
