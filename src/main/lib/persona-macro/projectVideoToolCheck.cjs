'use strict';

/**
 * projectVideoToolCheck.cjs — says whether a Project Video tool can actually
 * run, with an actionable reason when it cannot.
 *
 * A Project Video tool runs as a headless scheduled job, so:
 *   1. what it runs on — its mission, else its agent — must resolve as a PRD
 *      agentType (a shipped mission, or a file in <cwd>/.claude/missions/,
 *      <cwd>/.claude/agents/ or ~/.claude/agents/),
 *   2. agent sm must have a mission, whatever sm.md's tools line says, and
 *   3. when that file declares a tools list, the job is scoped to it, so
 *      that list must include the SM MCP save tools the run calls.
 *
 * The MCP name rule mirrors scripts/scheduler-mcp-server.cjs jobToolScope
 * (src/main never requires from scripts/; the test pins the agreement).
 * Plain Node, no Electron imports. Never throws.
 */

const { buildPersonaToolScope } = require('../claude/personaToolScope.cjs');

const MCP_SERVER = 'session-manager-scheduler';
const PROJECT_VIDEO_WRITE_ID = `mcp__${MCP_SERVER}__project_video_write`;
const PROJECT_VIDEO_REVIEW_WRITE_ID = `mcp__${MCP_SERVER}__project_video_review_write`;

/** The one agent that runs missions. */
const MISSION_AGENT = 'sm';

const PERSONA_PREFIX = 'A Project Video tool runs as a scheduled job, so its mission or persona must be '
  + 'a shipped mission or a file in <cwd>/.claude/missions/, <cwd>/.claude/agents/ or ~/.claude/agents/:';

/**
 * MCP tool names a scope admits, derived exactly as jobToolScope does:
 * entries starting 'mcp__'; the name after the second '__'.
 * @param {{ tools: string[] }} scope
 * @returns {Set<string>}
 */
function mcpToolNamesFromScope(scope) {
  const names = new Set();
  for (const entry of scope.tools.map(String)) {
    if (!entry.startsWith('mcp__')) continue;
    const i = entry.indexOf('__', 5);
    if (i > 0) names.add(entry.slice(i + 2));
  }
  return names;
}

/**
 * The mission a macro will have once `input` is saved over `existing`, as
 * macroLibrary.saveMacro decides it: a sent value wins (null removes), an
 * omitted one keeps the stored mission only while the agent is still sm.
 * @param {{ agentName?: string, mission?: string|null }} input
 * @param {{ agentName?: string, mission?: string|null }|null} [existing]
 * @returns {string|null|undefined}
 */
function missionAfterSave(input, existing) {
  if (input.mission !== undefined) return input.mission;
  return (input.agentName ?? existing?.agentName) === MISSION_AGENT ? existing?.mission : undefined;
}

/**
 * Checks `mission || agentName`, the agentType macroJobDispatch.cjs queues.
 * @param {{ cwd: string, agentName: string, mission?: string|null, job?: { review?: boolean }|null }} input
 * @param {{ assertAgentTypeWritable?: Function, resolvePrdPersonaForSpawn?: Function }} [deps]
 * @returns {Promise<{ ok: true }|{ ok: false, error: string }>}
 */
async function checkProjectVideoToolRunnable({ cwd, agentName, mission, job } = /** @type {any} */ ({}), deps = {}) {
  const assertWritable = deps.assertAgentTypeWritable
    || require('../prd/prdAgentType.cjs').assertAgentTypeWritable;
  const resolvePersona = deps.resolvePrdPersonaForSpawn
    || require('../claude/agentModelResolve.cjs').resolvePrdPersonaForSpawn;

  const runsOn = mission || agentName;
  const kind = mission ? 'mission' : 'persona';
  if (!runsOn || typeof runsOn !== 'string') {
    return { ok: false, error: `${PERSONA_PREFIX} no mission or persona (agentName) is set.` };
  }

  const needed = [['project_video_write', PROJECT_VIDEO_WRITE_ID]];
  if (job && job.review === true) needed.push(['project_video_review_write', PROJECT_VIDEO_REVIEW_WRITE_ID]);
  // Before sm's tools are read: with every tool allowed, plain sm would run with no video instructions.
  if (!mission && agentName === MISSION_AGENT) {
    return {
      ok: false,
      error: `Agent '${MISSION_AGENT}' has no video instructions of its own. `
        + `Set \`mission\` to a mission that lists ${needed.map(([, id]) => id).join(', ')} (a shipped mission or a file in <cwd>/.claude/missions/), or the run cannot save its video.`,
    };
  }

  try {
    await assertWritable(cwd, runsOn);
  } catch (err) {
    const msg = err && /** @type {Error} */ (err).message ? /** @type {Error} */ (err).message : String(err);
    return { ok: false, error: `${PERSONA_PREFIX} ${msg}` };
  }

  let persona;
  try {
    persona = await resolvePersona({ cwd, agentType: runsOn });
  } catch (err) {
    const msg = err && /** @type {Error} */ (err).message ? /** @type {Error} */ (err).message : String(err);
    return { ok: false, error: `${PERSONA_PREFIX} ${msg}` };
  }
  if (persona && persona.refusal) {
    return { ok: false, error: `${PERSONA_PREFIX} ${persona.refusal.code}: ${persona.refusal.detail}` };
  }
  if (!persona || !persona.personaPath) {
    return { ok: false, error: `${PERSONA_PREFIX} ${kind} '${runsOn}' could not be read.` };
  }

  const scope = buildPersonaToolScope(persona.tools, { loadout: persona.loadout });
  if (!scope) return { ok: true };

  const names = mcpToolNamesFromScope(scope);
  const missing = needed.filter(([name]) => !names.has(name)).map(([, id]) => id);
  if (missing.length === 0) return { ok: true };

  return {
    ok: false,
    error: `${mission ? 'Mission' : 'Persona'} '${runsOn}' lists its tools, and a scheduled job can call only the MCP tools its ${kind} lists. `
      + `Add ${missing.join(', ')} to the tools: line of ${persona.personaPath}, or the run cannot save its video.`,
  };
}

module.exports = {
  checkProjectVideoToolRunnable,
  missionAfterSave,
  mcpToolNamesFromScope,
  PROJECT_VIDEO_WRITE_ID,
  PROJECT_VIDEO_REVIEW_WRITE_ID,
};
