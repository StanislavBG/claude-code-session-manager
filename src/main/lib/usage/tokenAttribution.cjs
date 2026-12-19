// @ts-check
'use strict';

/**
 * Pure "where your tokens go" calculator for the History tab.
 * Input: deduped per-call usage rows (one row per message.id, see transcriptUsage.cjs).
 * Shares are COST-WEIGHTED AT API LIST PRICES (modelPricing.cjs) — the subscription
 * meter's per-type weights are not published, so list price is the best available proxy.
 */

const { costOfUsage } = require('../claude/modelPricing.cjs');

const KINDS = /** @type {const} */ (['job', 'epic', 'main', 'task', 'subagent']);
const TYPES = /** @type {const} */ (['input', 'cacheWrite', 'cacheRead', 'output']);
const GAP_5M = 300000;
const GAP_1H = 3600000;
const COLD_MIN_CONTEXT = 30000;

/**
 * @typedef {{ kind: string, sessionId: string, ts: string, model: string, input: number,
 *   cacheWrite: number, cacheWrite1h: number, cacheRead: number, output: number }} UsageRow
 * @typedef {(model: string, bucket: { inputTokens: number, outputTokens: number, cacheReadTokens: number,
 *   cacheCreationTokens: number, cacheCreation1hTokens: number }) => { costUsd: number }} CostOf
 * @typedef {{ lt5m: number, lt1h: number, gte1h: number }} GapBuckets
 * @typedef {{ id: string, severity: 'info'|'warn', message: string, sharePct: number }} Finding
 */

/** @param {unknown} v */
const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
/** @param {number} a @param {number} b */
const ratio = (a, b) => (b > 0 && Number.isFinite(a) ? Math.min(1, Math.max(0, a / b)) : 0);
/** @returns {GapBuckets} */
const emptyGaps = () => ({ lt5m: 0, lt1h: 0, gte1h: 0 });
/** @param {number} share */
const pct = (share) => Math.round(share * 1000) / 10;

/**
 * @param {unknown[]} rows
 * @param {{ costOf?: CostOf }} [opts]
 */
function computeTokenAttribution(rows, opts = {}) {
  /** @type {CostOf} */
  const costOf = opts.costOf || ((m, b) => costOfUsage(m, b));
  /** @param {string} model @param {number} i @param {number} w @param {number} w1h @param {number} r @param {number} o */
  const cost = (model, i, w, w1h, r, o) => n(costOf(model, {
    inputTokens: i, outputTokens: o, cacheReadTokens: r, cacheCreationTokens: w, cacheCreation1hTokens: w1h,
  }).costUsd);

  const totals = { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, costUsd: 0 };
  /** @type {Record<string, number>} */
  const typeCost = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  /** @type {Record<string, number>} */
  const kindCost = { job: 0, epic: 0, main: 0, task: 0, subagent: 0 };
  /** @type {Record<string, GapBuckets>} */
  const gapBucketsByKind = {};
  for (const k of KINDS) gapBucketsByKind[k] = emptyGaps();
  let jobWrite = 0;
  let jobWrite1h = 0;

  /** @type {Array<{ idx: number, t: number, sessionId: string, kind: string, ctx: number, fresh: number, total: number, writeCost: number }>} */
  const timed = [];
  const list = Array.isArray(rows) ? rows : [];
  list.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const r = /** @type {Record<string, unknown>} */ (raw);
    const kind = String(r.kind);
    if (!(/** @type {readonly string[]} */ (KINDS)).includes(kind)) return;
    const model = typeof r.model === 'string' ? r.model : '';
    const input = n(r.input);
    const cacheWrite = n(r.cacheWrite);
    const cacheWrite1h = Math.min(n(r.cacheWrite1h), cacheWrite);
    const cacheRead = n(r.cacheRead);
    const output = n(r.output);
    const total = cost(model, input, cacheWrite, cacheWrite1h, cacheRead, output);
    const cIn = cost(model, input, 0, 0, 0, 0);
    const cW = cost(model, 0, cacheWrite, cacheWrite1h, 0, 0);
    const cR = cost(model, 0, 0, 0, cacheRead, 0);
    const cO = cost(model, 0, 0, 0, 0, output);
    totals.calls += 1;
    totals.input += input;
    totals.cacheWrite += cacheWrite;
    totals.cacheRead += cacheRead;
    totals.output += output;
    totals.costUsd += total;
    typeCost.input += cIn;
    typeCost.cacheWrite += cW;
    typeCost.cacheRead += cR;
    typeCost.output += cO;
    kindCost[kind] += total;
    if (kind === 'job') { jobWrite += cacheWrite; jobWrite1h += cacheWrite1h; }
    const t = typeof r.ts === 'string' ? Date.parse(r.ts) : NaN;
    if (!Number.isFinite(t)) return;
    timed.push({
      idx, t, sessionId: String(r.sessionId), kind,
      ctx: input + cacheWrite + cacheRead, fresh: input + cacheWrite, total, writeCost: cW,
    });
  });

  timed.sort((a, b) => a.t - b.t || a.idx - b.idx);
  /** @type {Map<string, number>} */
  const lastTs = new Map();
  let startupWriteCost = 0;
  let coldCount = 0;
  let coldCost = 0;
  const coldGaps = emptyGaps();
  for (const c of timed) {
    const prev = lastTs.get(c.sessionId);
    lastTs.set(c.sessionId, c.t);
    if (prev === undefined) { startupWriteCost += c.writeCost; continue; }
    const gap = c.t - prev;
    const bucket = gap < GAP_5M ? 'lt5m' : gap < GAP_1H ? 'lt1h' : 'gte1h';
    gapBucketsByKind[c.kind][bucket] += 1;
    if (c.ctx > COLD_MIN_CONTEXT && c.fresh > 0.5 * c.ctx) {
      coldCount += 1;
      coldCost += c.total;
      coldGaps[bucket] += 1;
    }
  }

  const typeSum = typeCost.input + typeCost.cacheWrite + typeCost.cacheRead + typeCost.output;
  /** @type {Record<string, number>} */
  const costShareByType = {};
  for (const k of TYPES) costShareByType[k] = ratio(typeCost[k], typeSum);
  /** @type {Record<string, number>} */
  const costShareByKind = {};
  for (const k of KINDS) costShareByKind[k] = ratio(kindCost[k], totals.costUsd);
  const startupWriteShare = ratio(startupWriteCost, typeCost.cacheWrite);
  const coldTurns = { count: coldCount, costShare: ratio(coldCost, totals.costUsd), gapBuckets: coldGaps };

  /** @type {Finding[]} */
  const findings = [];
  if (startupWriteShare > 0.25) {
    findings.push({ id: 'startup-writes', severity: 'warn', sharePct: pct(startupWriteShare),
      message: `${pct(startupWriteShare)}% of cache-write cost is spent priming new sessions, so trim the startup context (MCP servers, CLAUDE.md, tools) every session loads.` });
  }
  if (coldTurns.costShare > 0.05) {
    findings.push({ id: 'cold-resumes', severity: 'warn', sharePct: pct(coldTurns.costShare),
      message: `${pct(coldTurns.costShare)}% of cost goes to mid-session turns that rebuild an expired cache, so resume idle sessions sooner or start fresh instead of resuming after a long gap.` });
  }
  if (costShareByType.output > 0.35) {
    findings.push({ id: 'output-heavy', severity: 'info', sharePct: pct(costShareByType.output),
      message: `${pct(costShareByType.output)}% of cost is output tokens, so ask for shorter answers or lower effort where long output is not needed.` });
  }
  const jg = gapBucketsByKind.job;
  const jobGaps = jg.lt5m + jg.lt1h + jg.gte1h;
  const share1h = ratio(jobWrite1h, jobWrite);
  if (jobGaps > 0 && jg.lt5m / jobGaps > 0.95 && share1h > 0.5) {
    findings.push({ id: 'job-ttl', severity: 'info', sharePct: pct(share1h),
      message: `${pct(share1h)}% of job cache writes use the pricier 1-hour TTL although job turns arrive within 5 minutes, so have jobs write 5-minute cache entries.` });
  }

  return { totals, costShareByType, costShareByKind, startupWriteShare, coldTurns, gapBucketsByKind, findings };
}

module.exports = { computeTokenAttribution };
