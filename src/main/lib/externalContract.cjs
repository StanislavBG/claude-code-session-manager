/**
 * externalContract.cjs — sole owner of the outside-contract version number.
 *
 * RULE: a change that breaks an outside caller of an admin route, an MCP
 * tool, an audit event or the admin-api.json shape increments
 * CONTRACT_VERSION. Additive changes (a new route, a new optional field) do
 * not.
 *
 * Why top-level lib/: the contract spans the admin HTTP transport, the MCP
 * server, the audit log and the token file — no single domain subfolder owns
 * it. Outside apps read the number (health route, unknown-route 404,
 * admin-api.json) instead of probing for a missing route.
 */

'use strict';

const CONTRACT_VERSION = 2;

// Read once; null when package.json is unreadable.
let APP_VERSION = null;
try { APP_VERSION = require('../../../package.json').version || null; } catch { APP_VERSION = null; }

/** @returns {{ contractVersion: number, appVersion: string | null }} */
function contractInfo() {
  return { contractVersion: CONTRACT_VERSION, appVersion: APP_VERSION };
}

/**
 * The health route's answer: contractInfo() plus the Task request keys, so an
 * outside caller can tell which optional keys this app accepts (additive keys
 * never bump contractVersion, and the strict Task schemas 400 an unknown key).
 * @returns {{ contractVersion: number, appVersion: string | null, taskBodyKeys: string[], taskRuntimeKeys: string[], taskGetKeys: string[] }}
 */
function healthInfo() {
  return {
    ...contractInfo(),
    taskBodyKeys: [...CONTRACT.taskBodyKeys],
    taskRuntimeKeys: [...CONTRACT.taskRuntimeKeys],
    taskGetKeys: [...CONTRACT.taskGetKeys],
  };
}

/** Recursively freeze a plain object/array literal. */
function deepFreeze(v) {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) deepFreeze(v[k]);
    Object.freeze(v);
  }
  return v;
}

/**
 * The outside contract — what an outside app may depend on. Every list here
 * is checked against the code by src/main/__tests__/externalContract.shape.test.cjs;
 * changing one changes contractFingerprint(), which must then be recorded
 * in CONTRACT_FINGERPRINTS (see the rule there).
 */
const CONTRACT = deepFreeze({
  routes: [
    { method: 'GET', path: '/__admin/health' },
    { method: 'POST', path: '/admin/feedback/open-session' },
    { method: 'POST', path: '/admin/macros/run' },
    { method: 'POST', path: '/admin/projects/create' },
    { method: 'POST', path: '/admin/services/pair-local' },
    { method: 'POST', path: '/admin/services/pair-local/confirm' },
    { method: 'GET', path: '/admin/epics' },
    { method: 'GET', path: '/admin/epic' },
    // GET /admin/events: no epicId → audit-log rows { events, next, more, gap } (eventKinds below);
    // ?epicId=<id>[&cwd][&after=<seq>][&kinds][&limit≤500] → that Epic's event-log replay { events, cursor, hasMore }.
    { method: 'GET', path: '/admin/events' },
    { method: 'GET', path: '/admin/agents' },
    { method: 'POST', path: '/admin/needs-you' },
    { method: 'POST', path: '/admin/needs-you/withdraw' },
    { method: 'GET', path: '/admin/needs-you' },
    { method: 'POST', path: '/admin/tasks' },
    { method: 'GET', path: '/admin/tasks' },
    { method: 'GET', path: '/admin/task' },
    { method: 'POST', path: '/admin/tasks/import' },
    { method: 'POST', path: '/admin/tasks/switch' },
    { method: 'GET', path: '/admin/validation-quality' },
    { method: 'GET', path: '/admin/usage-hold' },
    { method: 'POST', path: '/admin/usage-hold' },
    { method: 'POST', path: '/admin/ops/get' },
    { method: 'POST', path: '/admin/ops/set' },
  ],
  tools: {
    feedback_open_session: { required: ['toCwd', 'fromCwd', 'title', 'ask', 'where', 'motivation', 'acceptanceCriteria', 'body'] },
    epic_list: { required: ['cwd'] },
    epic_get: { required: ['cwd'], requiredOneOf: [['id', 'externalRef']] },
    feedback_reply: { required: ['message', 'outcome'] },
    agent_list: { required: [] },
    task_list: { required: ['cwd'] },
    task_get: { required: ['cwd', 'id'] },
    usage_hold_get: { required: [] },
  },
  epicStates: ['closed', 'awaiting_approval', 'needs_input', 'blocked', 'working', 'in_review', 'verified', 'open'],
  epicRecordFields: [
    'epicId', 'cwd', 'title', 'goal', 'tag', 'agentType', 'status', 'state', 'phase', 'blocked', 'prds',
    'verified', 'refuted', 'unvalidated', 'externalRef', 'source', 'createdAt', 'completedAt', 'verdicts',
    'planReviews', 'planReviewStats',
  ],
  // Keys of the `blocked` object on an Epic record (epicOutsideRead.cjs; `since` from epic/epicBlockedSince.cjs).
  epicBlockedFields: ['kind', 'prds', 'since'],
  receiptFields: ['jobs', 'chat'],
  epicStateChangedFields: ['at', 'kind', 'cwd', 'epicId', 'from', 'to', 'blockedKind', 'externalRef'],
  // Every `to` an epic_state_changed row can carry: the outside states plus 'gone' (epicStateEmitter.cjs EPIC_STATE_CHANGED_TO).
  epicStateChangedTo: ['closed', 'awaiting_approval', 'needs_input', 'blocked', 'working', 'in_review', 'verified', 'open', 'gone'],
  // Keys of an event-mode epic_cross_project_reply row (crossProjectReply.cjs replyAsEvent) as readEventsAfter returns it.
  replyEventFields: [
    'at', 'kind', 'cwd', 'epicId', 'fromCwd', 'fromEpicId', 'outcome', 'delivery', 'mode', 'externalRef',
    'message', 'referencePaths',
  ],
  // Keys of one row in GET /admin/agents?cwd=… (agentAdminRoutes.cjs publicAgent / publicMission + resolved).
  agentFields: [
    'name', 'kind', 'title', 'description', 'model', 'effort', 'tags', 'tools', 'executorOnly', 'agentCli', 'agentCliModel',
    'seedVersion', 'path', 'resolved',
  ],
  // Keys of one stored Needs you item (feedback-remote/needsYouStore.cjs) as the store and GET /admin/needs-you return it.
  needsYouItemFields: [
    'app', 'id', 'title', 'why', 'link', 'options', 'externalRef', 'status', 'answer', 'createdAt', 'updatedAt',
    'answeredAt',
  ],
  // Keys of a needs_you_answered row (feedback-remote/needsYouIpc.cjs) as readEventsAfter returns it; externalRef only when the item has one.
  needsYouAnsweredFields: ['at', 'kind', 'app', 'id', 'answer', 'externalRef'],
  // Keys of one Task in GET /admin/tasks (tasks/taskAdminRoutes.cjs TASK_FIELDS); GET /admin/task adds the text fields.
  taskFields: [
    'taskId', 'source', 'importId', 'importedAt', 'agent', 'missionId', 'model', 'provider', 'effort', 'priority', 'caller',
    'outputFormat', 'timeoutSec', 'slotWaitSec', 'sessionId', 'persisted', 'startedAt', 'endedAt', 'status',
    'exitCode', 'signal', 'durationMs', 'slotWaitMs', 'usage', 'costUsd', 'cliCostUsd', 'numTurns', 'quota',
    'promptBytes', 'promptSha256', 'outputBytes', 'outputSha256', 'phase',
  ],
  // Keys POST /admin/tasks accepts at the top level / under runtime, and GET /admin/task query keys
  // (tasks/taskAdminRoutes.cjs TASK_BODY_KEYS / TASK_RUNTIME_KEYS / TASK_GET_KEYS; the schemas are strict, so an unknown key is a 400).
  taskBodyKeys: ['cwd', 'agent', 'model', 'effort', 'missionId', 'prompt', 'timeoutSec', 'slotWaitSec', 'priority', 'caller', 'runtime', 'stream', 'ledger'],
  taskRuntimeKeys: [
    'outputFormat', 'settingSources', 'mcpConfig', 'strictMcpConfig', 'allowedTools', 'tools', 'maxTurns', 'systemPrompt',
    'appendSystemPrompt', 'jsonSchema', 'disallowedTools', 'skipPermissions', 'disableAutoMemory', 'sessionId', 'resume', 'persistSession',
    'cwd',
  ],
  taskGetKeys: ['cwd', 'id', 'after'],
  eventKinds: ['epic_state_changed', 'job_transition', 'epic_cross_project_reply', 'needs_you_answered'],
  adminApiFields: ['port', 'token', 'appVersion', 'contractVersion', 'features'],
});

/** JSON with object keys sorted at every level (arrays keep their order). */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

/** @returns {string} sha256 hex of the manifest in stable key order. */
function contractFingerprint() {
  return require('node:crypto').createHash('sha256').update(stableStringify(CONTRACT)).digest('hex');
}

/**
 * Accepted fingerprints for each contract version, oldest first; the last
 * entry of CONTRACT_FINGERPRINTS[CONTRACT_VERSION] is the current manifest.
 * - An additive change (a new route, a new optional field) appends its
 *   fingerprint to the current version's array; contractVersion stays.
 * - A breaking change increments CONTRACT_VERSION and starts a new array.
 */
const CONTRACT_FINGERPRINTS = Object.freeze({
  // v1 was unreleased when the manifest was completed (at/kind, epic_get requiredOneOf, then epic_cross_project_reply + feedback_reply + replyEventFields, then GET /admin/agents + agent_list + agentFields, then the Needs you routes + needsYouItemFields + needsYouAnsweredFields + needs_you_answered, then POST /admin/tasks, then GET /admin/tasks + GET /admin/task + POST /admin/tasks/import + taskFields, then task_list + task_get), so its first fingerprint was replaced, not appended.
  // Additive since: epicRecordFields + 'verdicts' (checked validator verdicts from plan-records/*.verdicts.json),
  // then GET /admin/validation-quality (validationQualityHandlers.cjs),
  // then 'phase' on epicRecordFields + taskFields (phaseProjection.cjs),
  // then POST /admin/tasks/switch (tasks/taskSwitchRoute.cjs),
  // then taskBodyKeys + taskRuntimeKeys + taskGetKeys (advertised on GET /__admin/health via healthInfo()),
  // then epicStateChangedTo: the pinned `to` set of epic_state_changed rows (the 8 outside states + 'gone',
  // back to the v1 shape 0.141.0 served; 0.142.0 served lifecycle words only, after C6 909f6e47 narrowed it).
  // then GET /admin/usage-hold (scheduler/usageHoldRoute.cjs): the 'pause above' hold POST /admin/tasks refuses on.
  // then usage_hold_get: the MCP tool over GET /admin/usage-hold (scheduler-mcp-server.cjs).
  // then POST /admin/projects/create (feedback-remote/projectCreate.cjs); no tool entry, mirroring macro_run.
  // then POST /admin/services/pair-local + /confirm (feedback-remote/servicePairLocalRoutes.cjs).
  // then 'planReviews' on epicRecordFields (stored plan-review records + release from plan-records/*.plan-review.json).
  // then 'planReviewStats' on epicRecordFields (planReviewStats.cjs: reviewed vs unreviewed plan comparison).
  // then provider on taskFields (import records may name a non-Anthropic provider).
  // then epicBlockedFields: the pinned keys of an Epic record's `blocked` object, adding `since` (epicBlockedSince.cjs).
  // then 'model' + 'effort' on taskBodyKeys (POST /admin/tasks without agent → ledger agent 'task').
  1: Object.freeze([
    '5a56abbb70184ff4a34346a5c6da4c5e6edbd756b54573c199b812d3f5a04101',
    '7383ff32c80561b1b2c505a78a1e8313ae2851bdc6e8fce6c6a88e1ab119bf5a',
    'b8af6788f3c5022346278194a8113455c47f3ab7a565e51d47c5e79c7f36fbd7',
    '2ddfa9e96382e6d2d8db6849361aeb89a62d86c237ad99d149ccb01c6b57db6a',
    'a5be9b9b073639b4622574c842ed9a41ebb39c24c0919d699b18d2e197a8eb67',
    'ffb97327f0bd2da7d3f29693171ee7ee53982d8347d20d009e5aa5baf2bc15d1',
    '4f4ee647977bb670c71db57c6fdfa8dc5db89ce789a1f05dbf23f9468dcff30b',
    '2c87717d95b8b7dceb8a2138affcd3fc990f762072691de7a433b2874fe89d4d',
    '9490d3b89b9468f20666553747b3d4be3558e78ffcb5b79d63397cfa4ddd5235',
    '799f062f9dd858b81afa20cf2153357e8fc7a3be2c748573d0f4c12b430d6683',
    'feaad10fabd300203314318c5484a8aed9b1cef496d2fbfb48464b06ff64628a',
    'e0ee3a1a0970e44c52b336d935ac59d05c4bfba3b4f3c602222292fbb5c77174',
    '6fa520f745b48c393733123633029537aa54109040081bed320fa976888f1e77',
    '355a29d2eede702bb5cc211ce466f799c1bac6cc9b6f1b4cc6d9c6ddda0b0636',
    '6d73519d2e56d3106e5e21045d1b4d5ad51dfe159e5cd999d31869c22daae79f',
  ]),
  // v2 (breaking): feedback_open_session now requires ask + where (proposal-ask-where-fields).
  // Additive since: 'jsonSchema' on taskRuntimeKeys (runtime.jsonSchema → --json-schema),
  // then 'ledger' on taskBodyKeys (POST /admin/tasks ledger:'session-manager', RULE-17 own ledger),
  // then POST /admin/usage-hold (scheduler/usageHoldRoute.cjs: sets 'pause above' on a human's quoted words).
  // then POST /admin/ops/get + /admin/ops/set (agentOps/agentOps.cjs: the sm_get/sm_set op registry),
  // then 'features' on adminApiFields (localAdminHttp.cjs: what this build can do, e.g. 'mission-loop').
  // then 'kind' on agentFields (GET /admin/agents lists missions too; 'agent' or 'mission' tells them apart).
  2: Object.freeze([
    '6bbafa637a384b9f6a34f6edfb56a6cbef51fcff6c591c27ddb88a5bb47fd8dc',
    '9396d8a3c38ccfa1d87afa3dca621043d98348f19f5f9ec2abcfec0fd2c8c9a5',
    '5a56892d078a6d0f812ceaaa7b4f9654d5f16ea6d0fcb0a6b3937e6e01e7e169',
    '756e63a4f2171f3df7e77e4cf1c52b6b6770a363eb6b5464d4c4b70ddac8e090',
    '7fea844bf5cdfebbe57ea37c041663f5398cff742065e9e2968ff2fd742607d1',
    '3cdffb02a53d957402e0d95919c0854f03a45fda7253b1488ae3def22323c313',
    'c8628ac9dbe8d7e5e7f611c62870d90f0a29ddfbd09eebb2c1e4e6047be67553',
    'a92b0960a930b3b653032555281e21bf870c3a9d3eb25c6a85e7fb507d545c75',
  ]),
});

module.exports = { CONTRACT_VERSION, contractInfo, healthInfo, CONTRACT, contractFingerprint, CONTRACT_FINGERPRINTS };
