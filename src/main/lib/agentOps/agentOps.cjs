'use strict';
/**
 * agentOps.cjs — one registry of named agent operations + two routes (owner
 * decisions 2026-12-17): an agent uses every Session Manager feature through FEW,
 * TIGHT tools. Domains add ops; never a new route or MCP tool per feature.
 *
 * OP CONTRACT (domain PRDs read this):
 *   Add a file src/main/lib/agentOps/ops/<domain>.cjs exporting an ARRAY of
 *   defineOp({...}) results. ops/index.cjs auto-discovers it — edit nothing else.
 *   defineOp({ name, kind, summary, args, humanQuote?, succeeded?, run })
 *     name       'domain.action' — /^[a-z][a-z_]*(\.[a-z_]+)+$/, unique (duplicate throws).
 *     kind       'get' (read, POST /admin/ops/get) | 'set' (change, POST /admin/ops/set).
 *     summary    one line for ops.list.
 *     args       zod schema; validated before run (400 invalid_args on failure).
 *     humanQuote sets default TRUE: the caller must pass humanRequestQuote that the
 *                human typed (or affirmed) in originClaudeSessionId; single-use per
 *                (session, op, sha256(humanRequestQuote)), reserved before run, used up only when succeeded(result) is true;
 *                a throw or a refused result (ok:false) frees it for a retry. Opt out ONLY with humanQuote:false.
 *     succeeded  optional (result) => boolean; default: success unless result is an object with ok === false.
 *                A refused set returns 200 unchanged, with no agent_op audit row.
 *     sensitive  get only, default false: can return file/transcript/MCP command text, so it
 *                refuses (403 caller_not_interactive) any caller without an interactive Epic.
 *     run(args, ctx) -> result (may be async). ctx = { originClaudeSessionId,
 *                cwd, epicId, deps } — deps = what index.cjs wired
 *                (sendToRenderer, onMacrosChanged, onNeedsYouChanged). Throw => 500 op_failed.
 *
 * ROUTES  POST /admin/ops/get | /admin/ops/set  (body ≤ 1 MiB, strict)
 *   { op, args?, originClaudeSessionId?, originProjectRoot?, humanRequestQuote? }
 *   400 invalid_request | 404 unknown_op | 400 wrong_kind | 400 invalid_args |
 *   403 caller_not_interactive (set or sensitive get, no Epic) | 403 human_request_unverified |
 *   409 request_already_used | 500 op_failed | 200 { ok, op, result }.
 *   One agent_op audit row per successful set (succeeded(result) true).
 * No Electron requires here.
 */

const crypto = require('crypto');
const { z } = require('zod');
const { readBody, sendJson } = require('../feedback-remote/localAdminHttp.cjs');

const MAX_BODY_BYTES = 1024 * 1024;
const QUOTE_TTL_MS = 24 * 60 * 60 * 1000;
const NAME_RE = /^[a-z][a-z_]*(\.[a-z_]+)+$/;

/** @typedef {{ name: string, kind: 'get'|'set', summary: string, args: any, humanQuote: boolean, sensitive: boolean, run: Function, succeeded: Function }} AgentOp */

/** Default success test: anything but an object whose ok is false. @param {any} r */
function defaultSucceeded(r) { return !(r && typeof r === 'object' && r.ok === false); }

/** @param {{ name: string, kind: 'get'|'set', summary: string, args: any, humanQuote?: boolean, sensitive?: boolean, succeeded?: Function, run: Function }} spec @returns {AgentOp} */
function defineOp(spec) {
  if (!spec || typeof spec.name !== 'string' || !NAME_RE.test(spec.name)) throw new Error(`agentOps: bad op name ${spec && spec.name}`);
  if (spec.kind !== 'get' && spec.kind !== 'set') throw new Error(`agentOps: ${spec.name} kind must be get|set`);
  if (typeof spec.run !== 'function') throw new Error(`agentOps: ${spec.name} needs run()`);
  if (!spec.args || typeof spec.args.safeParse !== 'function') throw new Error(`agentOps: ${spec.name} args must be a zod schema`);
  if (spec.succeeded !== undefined && typeof spec.succeeded !== 'function') throw new Error(`agentOps: ${spec.name} succeeded must be a function`);
  const humanQuote = spec.kind === 'set' ? spec.humanQuote !== false : spec.humanQuote === true;
  return { name: spec.name, kind: spec.kind, summary: String(spec.summary || ''), args: spec.args, humanQuote, sensitive: spec.sensitive === true, run: spec.run, succeeded: spec.succeeded || defaultSucceeded };
}

/** @param {AgentOp[]} ops @returns {Map<string, AgentOp>} */
function buildRegistry(ops) {
  const m = new Map();
  for (const op of ops) {
    if (m.has(op.name)) throw new Error(`agentOps: duplicate op ${op.name}`);
    m.set(op.name, op);
  }
  return m;
}

/** @param {AgentOp} op */
function describe(op) {
  /** @type {any} */
  const row = { name: op.name, kind: op.kind, summary: op.summary, humanQuote: op.humanQuote, sensitive: op.sensitive };
  try {
    const js = /** @type {any} */ (z).toJSONSchema(op.args, { unrepresentable: 'any' });
    // 'any' turns an unrepresentable schema (z.custom) into {} — say so instead of implying "anything goes".
    if (Object.keys(js).filter((k) => k !== '$schema').length === 0) {
      row.args = {};
      row.argsNote = 'args schema has no JSON Schema form; see the op summary';
    } else row.args = js;
  } catch (e) {
    row.args = {};
    row.argsNote = `args schema not convertible: ${e instanceof Error ? e.message : String(e)}`;
  }
  return row;
}

const listOpsOp = defineOp({
  name: 'ops.list',
  kind: 'get',
  summary: 'List every agent op with its kind, summary, humanQuote flag and JSON-schema args. A humanQuote is used up only by a successful set; a thrown or refused (ok:false) result leaves it reusable.',
  args: z.object({}).strict(),
  run: (/** @type {any} */ _a, /** @type {any} */ ctx) => ctx.listOps(),
});

/** @type {Map<string, AgentOp> | null} */
let defaultRegistry = null;
function registry() {
  if (!defaultRegistry) defaultRegistry = buildRegistry([listOpsOp, ...require('./ops/index.cjs').loadOps()]);
  return defaultRegistry;
}

/** All registered ops, described (ops.list shape). @param {Map<string, AgentOp>} [reg] */
function listOps(reg) {
  return [...(reg || registry()).values()].map(describe);
}

const HUMAN_REQUEST_UNVERIFIED_REASON = 'humanRequestQuote must be an exact whole message (at least 8 characters and 2 words) or at least 20 characters of one the human typed (or a question the human affirmed) in this session; an app restart clears that record, so ask the human to type the request again';

const bodySchema = z.object({
  op: z.string().min(1).max(200),
  args: z.any().optional(),
  originClaudeSessionId: z.string().min(1).max(128).optional(),
  originProjectRoot: z.string().min(1).max(4096).optional(),
  humanRequestQuote: z.string().min(1).max(8000).optional(),
}).strict();

/** Stable JSON for hashing args. @param {any} v @returns {string} */
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {any} [deps] index.cjs callbacks (passed to run as ctx.deps) + test seams:
 *   ops (array replacing discovery), resolveProjectContext, findHumanPromptContaining,
 *   findAffirmedQuestion, appendAuditEvent, now.
 */
function registerAgentOpsRoutes(adminHttp, deps = {}) {
  const reg = deps.ops ? buildRegistry([listOpsOp, ...deps.ops]) : registry();
  const ledger = () => require('../feedback-remote/humanPromptLedger.cjs');
  const resolveContext = deps.resolveProjectContext
    || ((/** @type {any} */ o) => require('../projectRootResolve.cjs').resolveProjectContext(o));
  const findPrompt = deps.findHumanPromptContaining
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n, /** @type {any} */ o) => ledger().findHumanPromptContaining(s, q, n, o));
  const findAffirmed = deps.findAffirmedQuestion
    || ((/** @type {string} */ s, /** @type {string} */ q, /** @type {number} */ n) => ledger().findAffirmedQuestion(s, q, n));
  const audit = deps.appendAuditEvent
    || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
  const now = deps.now || Date.now;
  /** @type {Map<string, number>} */
  const usedQuotes = new Map();

  for (const kind of /** @type {const} */ (['get', 'set'])) {
    adminHttp.registerRoute('POST', `/admin/ops/${kind}`, async (/** @type {any} */ req, /** @type {any} */ res) => {
      const bad = (/** @type {any} */ details) => sendJson(res, 400, { ok: false, error: 'invalid_request', details });
      let raw;
      try { raw = await readBody(req, MAX_BODY_BYTES); } catch (e) { bad(e instanceof Error ? e.message : String(e)); return; }
      let json;
      try { json = JSON.parse(raw || '{}'); } catch { bad('body is not valid JSON'); return; }
      const parsed = bodySchema.safeParse(json);
      if (!parsed.success) { bad(parsed.error.issues); return; }
      const { op: name, originClaudeSessionId, originProjectRoot, humanRequestQuote } = parsed.data;
      const rawArgs = parsed.data.args === undefined ? {} : parsed.data.args;
      const op = reg.get(name);
      if (!op) { sendJson(res, 404, { ok: false, error: 'unknown_op', op: name }); return; }
      if (op.kind !== kind) {
        sendJson(res, 400, { ok: false, error: 'wrong_kind', op: name, reason: `${name} is a ${op.kind} op; POST /admin/ops/${op.kind}` });
        return;
      }
      /** @type {any} */
      let pc = null;
      if (originClaudeSessionId || originProjectRoot) {
        try { pc = resolveContext({ originClaudeSessionId, originProjectRoot }); } catch { pc = null; }
      }
      const epicId = (pc && pc.epicId) || null;
      const cwd = (pc && (pc.epicCwd || pc.cwd)) || null;

      let quoteKey = null;
      if ((kind === 'set' || op.sensitive) && (!epicId || !originClaudeSessionId)) {
        sendJson(res, 403, { ok: false, error: 'caller_not_interactive', reason: `${kind === 'set' ? 'set ops' : `${name} (sensitive)`} run only from an interactive Epic session` });
        return;
      }
      const argsParsed = op.args.safeParse(rawArgs);
      if (!argsParsed.success) { sendJson(res, 400, { ok: false, error: 'invalid_args', op: name, issues: argsParsed.error.issues }); return; }
      const args = argsParsed.data;
      if (kind === 'set') {
        if (op.humanQuote) {
          const t = now();
          let found = null;
          if (humanRequestQuote) {
            try { found = findPrompt(originClaudeSessionId, humanRequestQuote, t, { allowShortWhole: true }) || findAffirmed(originClaudeSessionId, humanRequestQuote, t); } catch { found = null; }
          }
          if (!found) {
            sendJson(res, 403, { ok: false, error: 'human_request_unverified', reason: HUMAN_REQUEST_UNVERIFIED_REASON });
            return;
          }
          for (const [k, at] of usedQuotes) if (t - at > QUOTE_TTL_MS) usedQuotes.delete(k);
          quoteKey = `${originClaudeSessionId}\n${name}\n${crypto.createHash('sha256').update(String(humanRequestQuote)).digest('hex')}`;
          if (usedQuotes.has(quoteKey)) {
            sendJson(res, 409, { ok: false, error: 'request_already_used', reason: 'this human request already authorized this op' });
            return;
          }
          // Reserve synchronously (no await since the check) so a concurrent identical call sees it.
          usedQuotes.set(quoteKey, t);
        }
      }

      let result;
      try {
        result = await op.run(args, { originClaudeSessionId: originClaudeSessionId || null, cwd, epicId, deps, listOps: () => listOps(reg) });
      } catch (e) {
        if (quoteKey) usedQuotes.delete(quoteKey);
        sendJson(res, 500, { ok: false, error: 'op_failed', op: name, reason: e instanceof Error ? e.message : String(e), ...(e && typeof (/** @type {any} */ (e)).code === 'string' ? { code: /** @type {any} */ (e).code } : {}) });
        return;
      }
      if (kind === 'set') {
        let ok = false;
        try { ok = !!op.succeeded(result); } catch { ok = false; }
        if (!ok) {
          if (quoteKey) usedQuotes.delete(quoteKey);
          sendJson(res, 200, { ok: true, op: name, result: result === undefined ? null : result });
          return;
        }
        if (quoteKey) usedQuotes.set(quoteKey, now());
        try { audit('agent_op', { op: name, cwd, epicId, claudeSessionId: originClaudeSessionId }); } catch { /* best-effort */ }
      }
      sendJson(res, 200, { ok: true, op: name, result: result === undefined ? null : result });
    });
  }
}

/** @type {any} */
let agentOpsDeps = {};
/** Wire the index.cjs deps for in-process callers (runOpForAmbient). @param {any} deps */
function setAgentOpsDeps(deps) { agentOpsDeps = deps || {}; }
function getAgentOpsDeps() { return agentOpsDeps; }

/**
 * Run an op in-process for the Ambient Agent. Same registry, args validation,
 * succeeded() and agent_op audit as POST /admin/ops/*; human evidence = a
 * claimed recorded turn (turnLedger) instead of Epic + typed quote. Never throws.
 * @param {string} name @param {any} rawArgs
 * @param {{ turnId: string, ledger: any, cwd?: string|null, epicId?: string|null, deps?: any, ops?: AgentOp[], appendAuditEvent?: Function }} opts
 * @returns {Promise<{ ok: true, result: any } | { ok: false, error: string, reason?: string, issues?: any }>}
 */
async function runOpForAmbient(name, rawArgs, opts) {
  try {
    const o = opts || /** @type {any} */ ({});
    const { turnId, ledger } = o;
    const reg = o.ops ? buildRegistry([listOpsOp, ...o.ops]) : registry();
    const op = typeof name === 'string' ? reg.get(name) : undefined;
    if (!op) return { ok: false, error: 'unknown_op' };
    if (!require('../ambient/ambientOps.cjs').isAmbientAllowed(name, op)) return { ok: false, error: 'not_allowed' };
    const argsParsed = op.args.safeParse(rawArgs === undefined ? {} : rawArgs);
    if (!argsParsed.success) return { ok: false, error: 'invalid_args', issues: argsParsed.error.issues };
    if (!ledger || typeof turnId !== 'string') return { ok: false, error: 'turn_unverified' };
    let claimed = false;
    if (op.kind === 'set') {
      let got = false;
      try { got = ledger.claimTurn(turnId, name) === true; } catch { got = false; }
      if (!got) {
        let t = null;
        try { t = ledger.getTurn(turnId); } catch { t = null; }
        const used = t && Array.isArray(t.claimedBy) && t.claimedBy.includes(name);
        return { ok: false, error: used ? 'turn_already_used' : 'turn_unverified' };
      }
      claimed = true;
    } else {
      let t = null;
      try { t = ledger.getTurn(turnId); } catch { t = null; }
      if (!t) return { ok: false, error: 'turn_unverified' };
    }
    const release = () => { if (claimed) { try { ledger.releaseTurn(turnId, name); } catch { /* ignore */ } } };
    const cwd = o.cwd ?? null;
    const epicId = o.epicId ?? null;
    const deps = o.deps ?? getAgentOpsDeps();
    let result;
    try {
      result = await op.run(argsParsed.data, { originClaudeSessionId: null, cwd, epicId, deps, origin: `ambient:${turnId}`, listOps: () => listOps(reg) });
    } catch (e) {
      release();
      return { ok: false, error: 'op_failed', reason: e instanceof Error ? e.message : String(e) };
    }
    if (op.kind === 'set') {
      let ok = false;
      try { ok = !!op.succeeded(result); } catch { ok = false; }
      if (!ok) { release(); return { ok: true, result: result === undefined ? null : result }; }
      const audit = o.appendAuditEvent || (deps && deps.appendAuditEvent)
        || ((/** @type {string} */ k, /** @type {any} */ f) => require('../telemetry/auditLog.cjs').appendAuditEvent(k, f));
      try { audit('agent_op', { op: name, cwd, epicId, claudeSessionId: null, origin: 'ambient', turnId }); } catch { /* best-effort */ }
    }
    return { ok: true, result: result === undefined ? null : result };
  } catch (e) {
    return { ok: false, error: 'op_failed', reason: e instanceof Error ? e.message : String(e) };
  }
}

module.exports = { HUMAN_REQUEST_UNVERIFIED_REASON, defineOp, listOps, registerAgentOpsRoutes, buildRegistry, runOpForAmbient, setAgentOpsDeps, getAgentOpsDeps };
