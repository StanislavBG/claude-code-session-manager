'use strict';

/**
 * agentsIpc.cjs — registers the `agents:*` IPC handlers (Agent Library CRUD + persona/model/effort
 * resolvers). Every handler that takes a payload parses it through ipcSchemas.cjs's
 * `validated(...)` before agentLibrary (or a resolver) sees it.
 */

const { schemas, validated } = require('./ipcSchemas.cjs');
const agentLibrary = require('./agentLibrary.cjs');
const personaUpgrade = require('./lib/persona-macro/personaUpgrade.cjs');
const agentModelResolve = require('./lib/claude/agentModelResolve.cjs');
const agentEffortResolve = require('./lib/claude/agentEffortResolve.cjs');
const { resolveEffectiveModelInfo } = require('./lib/claude/effectiveModelInfo.cjs');
const { sendIfAlive } = require('./lib/sendToRenderer.cjs');

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * agents:save-persona body — strict persona schema, then write, then one
 * `agents:changed`. Shared by the IPC handler and the persona.save agent op.
 * Throws (writes nothing) on an invalid persona.
 * @param {any} payload @param {(ch: string, p: any) => void} [emit] @param {{ globalDir?: string, validatePath?: (p: string) => string, writeTextAtomic?: (p: string, t: string) => Promise<void> }} [opts]
 */
async function savePersonaAndNotify(payload, emit, opts = {}) {
  const parsed = schemas.agentsSavePersona.safeParse(payload);
  if (!parsed.success) throw new Error(`invalid persona: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const result = await agentLibrary.savePersona({ ...parsed.data, ...(opts.globalDir ? { globalDir: opts.globalDir } : {}), ...(opts.validatePath ? { validatePath: opts.validatePath } : {}), ...(opts.writeTextAtomic ? { writeTextAtomic: opts.writeTextAtomic } : {}) });
  if (emit) emit('agents:changed', {});
  return result;
}

/**
 * agents:delete-persona body. `requireExisting` (agent op) throws on an unknown
 * persona instead of the IPC's idempotent no-op.
 * @param {any} payload @param {(ch: string, p: any) => void} [emit] @param {{ globalDir?: string, requireExisting?: boolean, validatePath?: (p: string) => string }} [opts]
 */
async function deletePersonaAndNotify(payload, emit, opts = {}) {
  const { name } = schemas.agentsDeletePersona.parse(payload);
  const globalDir = opts.globalDir || path.join(os.homedir(), '.claude', 'agents');
  if (opts.requireExisting && !fs.existsSync(path.join(globalDir, `${name}.md`))) throw new Error(`unknown persona: ${name}`);
  const result = await agentLibrary.deletePersona({ name, ...(opts.globalDir ? { globalDir: opts.globalDir } : {}), ...(opts.validatePath ? { validatePath: opts.validatePath } : {}) });
  if (emit) emit('agents:changed', {});
  return result;
}

/**
 * @param {{ ipcMain: any, getWindow: () => any }} opts
 */
function registerAgentsHandlers({ ipcMain, getWindow }) {
  // Agent Library nav page (Home face only) — its one read: every global
  // `~/.claude/agents/*.md` persona, each with `shadowedIn` = open projects
  // carrying an IGNORED same-name `<cwd>/.claude/agents/<name>.md`.
  ipcMain.handle('agents:list-personas', () => agentLibrary.listPersonas());
  // Agent Library CRUD over global personas only: `agents:save-persona` writes,
  // `agents:delete-persona` removes. Each mutation broadcasts `agents:changed`
  // so Agent Library and Tag Library — two independently-mounted panels, each
  // with its own `listPersonas()` snapshot — both refresh off the one file.
  function broadcastAgentsChanged() {
    sendIfAlive(getWindow(), 'agents:changed', {});
  }
  const emitAgents = () => broadcastAgentsChanged();
  ipcMain.handle('agents:save-persona', validated(schemas.agentsSavePersona, (payload) => savePersonaAndNotify(payload, emitAgents)));
  ipcMain.handle('agents:delete-persona', validated(schemas.agentsDeletePersona, (payload) => deletePersonaAndNotify(payload, emitAgents)));
  ipcMain.handle('agents:take-bundled-persona', validated(schemas.agentsTakeBundledPersona, ({ name }) => takeBundledPersonaAndNotify(name, emitAgents)));
  ipcMain.handle('agents:dismiss-persona-upgrade', validated(schemas.agentsDismissPersonaUpgrade, ({ name, bundledVersion }) =>
    dismissPersonaUpgradeAndNotify(name, bundledVersion, emitAgents)));
  ipcMain.handle('agents:retire-persona', validated(schemas.agentsRetirePersona, ({ name }) => retirePersonaAndNotify(name, emitAgents)));
  ipcMain.handle('agents:dismiss-persona-retire', validated(schemas.agentsDismissPersonaRetire, ({ name }) => dismissPersonaRetireAndNotify(name, emitAgents)));
  ipcMain.handle('agents:reset-default-config', validated(schemas.agentsResetDefaultConfig, () => resetDefaultConfigAndNotify(emitAgents)));
  // New Epic AIM composer (epicIntake.ts's `agentBody`/`agentPath`): the
  // global ~/.claude/agents/<name>.md wins when it exists; <cwd>/.claude/agents/<name>.md
  // is used only when there is no global file (a project-only agent), so an Epic's
  // opening prompt carries the persona body that actually applies to its cwd. Read-only.
  ipcMain.handle('agents:get-persona-body', validated(schemas.agentsGetPersonaBody, (payload) =>
    agentLibrary.getPersonaBody(payload)));

  // "What will this Epic's launch actually use for --model?" — the SAME
  // resolver chatRunner.cjs's Chat-view launch calls in-process
  // (agentModelResolve.cjs's resolveEpicModel), reached here so Terminal's
  // launch (EpicTerminalPane.tsx, a renderer module with no fs access) agrees
  // with Chat by calling the identical function rather than a second one that
  // is merely supposed to. Pinned Epics (agentSnapshotId) read the model from
  // their AgentSnapshot (epicSpawnPlan.cjs's resolveEpicTurnModel). Never throws.
  ipcMain.handle('agents:resolve-epic-model', validated(schemas.agentsResolveEpicModel, (payload) =>
    require('./lib/epic/epicSpawnPlan.cjs').resolveEpicTurnModel(payload)));
  // Effort twin of the above (agentEffortResolve.cjs): Terminal appends
  // `--effort <level>` only when `effort` is non-null. Never throws.
  ipcMain.handle('agents:resolve-epic-effort', validated(schemas.agentsResolveEpicEffort, (payload) =>
    agentEffortResolve.resolveEpicEffort(payload)));

  // "What will this Epic actually run as?" (PRD: effective-model-resolver) —
  // persona alias + evidence-based concrete model id + provenance, for a given
  // (cwd, agentType). Read-only observer; never affects what a launch resolves.
  ipcMain.handle('agents:resolve-model-info', validated(schemas.agentsResolveModelInfo, (payload) =>
    resolveEffectiveModelInfo(payload)));

  // Gear armory read model (agentArmory.cjs) for the character sheet. Read-only;
  // bannedTools is the scheduler's headless disallow list (lazy-required: scheduler.cjs is heavy).
  ipcMain.handle('agents:armory', validated(schemas.agentsArmory, (payload) =>
    require('./lib/claude/agentArmory.cjs').buildArmory({
      cwd: payload.cwd,
      deps: { bannedTools: [...require('./scheduler.cjs').HEADLESS_DISALLOWED_TOOLS] },
    })));
  // Missions (shipped + one project's) and the measured context size at session start. Read-only.
  ipcMain.handle('agents:list-missions', validated(schemas.agentsListMissions, (payload) =>
    require('./lib/persona-macro/missionLibrary.cjs').listMissions(payload)));
  ipcMain.handle('agents:context-start', validated(schemas.agentsContextStart, (payload) =>
    require('./lib/claude/contextStart.cjs').readContextStart(payload)));
}

/**
 * agents:take-bundled-persona body — adopt the bundled seed, then one `agents:changed`.
 * Shared by the IPC handler and the persona.take_bundled agent op.
 * @param {string} name @param {(ch: string, p: any) => void} [emit]
 */
async function takeBundledPersonaAndNotify(name, emit) {
  const result = await personaUpgrade.takeBundledPersona(name);
  if (emit) emit('agents:changed', {});
  return result;
}

/**
 * agents:dismiss-persona-upgrade body — record the dismissal, then one `agents:changed`.
 * Shared by the IPC handler and the persona.dismiss_upgrade agent op.
 * @param {string} name @param {number} bundledVersion @param {(ch: string, p: any) => void} [emit]
 */
async function dismissPersonaUpgradeAndNotify(name, bundledVersion, emit) {
  const result = await personaUpgrade.dismissPersonaUpgrade(name, bundledVersion);
  if (emit) emit('agents:changed', {});
  return result;
}

/**
 * agents:retire-persona body — back up + remove a retired/optional persona, then one `agents:changed`.
 * @param {string} name @param {(ch: string, p: any) => void} [emit] @returns {Promise<{ backupPath: string }>}
 */
async function retirePersonaAndNotify(name, emit) {
  const { backupPath } = await personaUpgrade.retirePersona(name);
  if (emit) emit('agents:changed', {});
  return { backupPath };
}

/**
 * agents:dismiss-persona-retire body — Keep mine for a retire, then one `agents:changed`.
 * @param {string} name @param {(ch: string, p: any) => void} [emit]
 */
async function dismissPersonaRetireAndNotify(name, emit) {
  await personaUpgrade.dismissPersonaRetire(name);
  if (emit) emit('agents:changed', {});
  return { ok: true };
}

/**
 * agents:reset-default-config body — retire every unedited retired/optional persona, then one `agents:changed`.
 * @param {(ch: string, p: any) => void} [emit]
 */
async function resetDefaultConfigAndNotify(emit) {
  const result = await personaUpgrade.resetToDefaultConfiguration();
  if (emit) emit('agents:changed', {});
  return result;
}

module.exports = {
  registerAgentsHandlers, savePersonaAndNotify, deletePersonaAndNotify, takeBundledPersonaAndNotify, dismissPersonaUpgradeAndNotify,
  retirePersonaAndNotify, dismissPersonaRetireAndNotify, resetDefaultConfigAndNotify,
};
