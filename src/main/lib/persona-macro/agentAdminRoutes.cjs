/**
 * agentAdminRoutes.cjs — read-only admin HTTP route over the installed agents
 * (agentLibrary.cjs's listPersonas) plus the missions (missionLibrary.cjs's
 * listMissions), so an outside app on this machine can launch from the same
 * roster with a pinned model instead of copying instructions into its own
 * prompts. An agent file that exists only in <cwd>/.claude/agents/ still runs
 * but is missing from this list; as a mission in <cwd>/.claude/missions/ it is
 * listed when the caller passes cwd.
 *
 *   GET /admin/agents[?cwd=<abs>]
 *     → 200 { ok: true, agents } sorted by name, one row per name. Each row
 *       carries name, kind ('agent' | 'mission'), title, description, model,
 *       effort, tags, tools, executorOnly, agentCli, agentCliModel,
 *       seedVersion, path — never the instructions or the per-project override
 *       details.
 *       Shipped missions are always listed, a project's own only with cwd.
 *       When an agent and a mission share a name, the row is the file that
 *       would run: resolvePersona (personaResolve.cjs) decides.
 *       With cwd, each agent also has resolved: { modelId, modelAlias,
 *       modelSource, effort, effortSource } (effectiveModelInfo.cjs), or
 *       resolved: null when that persona's resolution throws. modelAlias is
 *       the effective alias: the persona's own, or the Settings default when
 *       the persona inherits. All mission rows share ONE resolver call (every
 *       mission runs with sm's model and effort, and a resolve reads the queue,
 *       history and transcripts synchronously); their modelId is the sm row's
 *       when sm has the same modelAlias.
 *
 * A query the schema rejects → 400 { ok: false, error: 'invalid query', details }.
 * A cwd that is not absolute or has no session-manager-operations folder →
 * 400 { ok: false, error: <reason> }.
 *
 * Writes no file and no audit row. Auth/loopback binding are the injected
 * localAdminHttp.cjs transport's job (see index.cjs).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { schemas } = require('../../ipcSchemas.cjs');
const { sendJson } = require('../feedback-remote/localAdminHttp.cjs');
const { opsPath } = require('../opsOwnership.cjs');

/** @param {unknown} cwd @returns {string | null} the reason this cwd is not a project, or null. */
function projectProblem(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return 'cwd must be an absolute path';
  let dir;
  try {
    dir = opsPath(cwd);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  try {
    if (!fs.statSync(dir).isDirectory()) return 'cwd has no session-manager-operations folder';
  } catch {
    return 'cwd has no session-manager-operations folder';
  }
  return null;
}

/** @param {any} p the listPersonas row → the outside-facing fields only. */
function publicAgent(p) {
  return {
    name: p.name,
    kind: 'agent',
    title: p.title ?? null,
    description: p.description ?? null,
    model: p.model ?? null,
    effort: p.effort ?? null,
    tags: Array.isArray(p.tags) ? p.tags : [],
    tools: Array.isArray(p.tools) ? p.tools : [],
    executorOnly: p.executorOnly === true,
    agentCli: p.agentCli ?? null,
    agentCliModel: p.agentCliModel ?? null,
    seedVersion: p.seedVersion ?? null,
    path: p.path ?? null,
  };
}

/**
 * The same keys as publicAgent, for one mission.
 * @param {any} row the listMissions row
 * @param {{ fm: Record<string, string>, path: string }} resolved the resolvePersona answer; its fm holds sm's model and effort
 */
function publicMission(row, resolved) {
  const { fm } = resolved;
  return {
    name: row.id,
    kind: 'mission',
    title: row.title ?? null,
    description: row.description ?? null,
    model: fm.model ?? null,
    effort: fm.effort ?? null,
    tags: require('../../agentLibrary.cjs').parseTools(fm.tags),
    tools: Array.isArray(row.tools) ? row.tools : [],
    executorOnly: String(fm.executorOnly).trim() === 'true',
    agentCli: null,
    agentCliModel: null,
    seedVersion: null,
    path: resolved.path,
  };
}

/** @param {any} info the resolveEffectiveModelInfo answer → the outside-facing `resolved` object. */
function publicResolved(info) {
  return {
    modelId: info?.resolvedModelId ?? null,
    modelAlias: info?.modelAlias ?? null,
    modelSource: info?.modelSource ?? null,
    effort: info?.personaEffort ?? null,
    effortSource: info?.personaEffortSource ?? null,
  };
}

/**
 * @param {{ registerRoute: Function }} adminHttp
 * @param {{ listPersonas?: () => Promise<any[]>, listMissions?: (opts: { cwd?: string }) => any[], resolvePersona?: (cwd: string | undefined, name: string) => any, resolveEffectiveModelInfo?: (args: { cwd: string, agentType: string }) => Promise<any> }} [deps]
 */
function registerAdminRoute(adminHttp, deps = {}) {
  // Lazy defaults: agentLibrary pulls in the sessions store + config manager.
  const listPersonas = deps.listPersonas || (() => require('../../agentLibrary.cjs').listPersonas());
  const listMissions = deps.listMissions
    || ((/** @type {{ cwd?: string }} */ opts) => require('./missionLibrary.cjs').listMissions(opts));
  const resolvePersona = deps.resolvePersona
    || ((/** @type {any} */ cwd, /** @type {string} */ name) => require('./personaResolve.cjs').resolvePersona(cwd, name));
  const resolveInfo = deps.resolveEffectiveModelInfo
    || ((/** @type {{ cwd: string, agentType: string }} */ args) => require('../claude/effectiveModelInfo.cjs').resolveEffectiveModelInfo(args));

  adminHttp.registerRoute('GET', '/admin/agents', async (/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ query) => {
    let input;
    try {
      input = schemas.adminListAgentsQuery.parse(Object.fromEntries(query ?? []));
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'invalid query', details: e?.issues ?? e?.message });
      return;
    }
    if (input.cwd !== undefined) {
      const problem = projectProblem(input.cwd);
      if (problem) {
        sendJson(res, 400, { ok: false, error: problem });
        return;
      }
    }

    const personas = await listPersonas();
    /** @type {any[]} */
    const missions = [];
    for (const row of listMissions(input.cwd !== undefined ? { cwd: input.cwd } : {})) {
      const resolved = resolvePersona(input.cwd, row.id);
      if (resolved?.source === 'mission' || resolved?.source === 'project-mission') missions.push(publicMission(row, resolved));
    }
    const missionNames = new Set(missions.map((m) => m.name));
    /** @type {any[]} */
    const installed = personas.map(publicAgent).filter((a) => !missionNames.has(a.name));
    const agents = [...installed, ...missions]
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    if (input.cwd !== undefined) {
      const cwd = input.cwd;
      await Promise.all(installed.map(async (agent) => {
        try {
          agent.resolved = publicResolved(await resolveInfo({ cwd, agentType: agent.name }));
        } catch {
          agent.resolved = null;
        }
      }));
      if (missions.length > 0) {
        let shared = null;
        try {
          shared = publicResolved(await resolveInfo({ cwd, agentType: missions[0].name }));
          // Nearly every session runs sm, so its id is the best evidence for the concrete one.
          const sm = installed.find((a) => a.name === 'sm')?.resolved;
          if (sm?.modelId && sm.modelAlias === shared.modelAlias) shared.modelId = sm.modelId;
        } catch {
          shared = null;
        }
        for (const mission of missions) mission.resolved = shared;
      }
    }

    sendJson(res, 200, { ok: true, agents });
  });
}

module.exports = { registerAdminRoute };
