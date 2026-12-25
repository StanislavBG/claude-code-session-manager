'use strict';

/**
 * epicSpawnPlan.cjs — decides the spawn cwd AND the --resume/--session-id flag for an Epic's
 * chat run TOGETHER (PRD 1319). They used to be computed independently: the flag from "does a
 * transcript exist under ANY encoding" and the cwd separately, so a transcript stranded under a
 * swept /tmp worktree encoding produced `--resume` from a cwd that cannot see it ("No
 * conversation found"), the flag-swap retry then hit `--session-id` ("already in use"), and both
 * doors were locked.
 *
 * Three-way decision: (1) re-attach — resolveEpicSpawnCwd({restore:true}) re-attaches the Epic's
 * own branch at the SAME recorded path (encoding unchanged), so the CLI sees the transcript again;
 * (2) project-cwd fallback — when that spawn cwd cannot see the transcript but the project cwd can
 * (transcript filed under encodeCwd(project cwd)), spawn from the project cwd; nothing forks since
 * it writes to the directory it already occupies; (3) refuse BEFORE spawning with a message stating
 * the real cause, never claim a flag that cannot work. Reachable = "some existing transcript lives
 * under encodeCwd(candidate cwd)" and the candidate is a real directory.
 *
 * A turn-1 `worktreeDirHint` lets a brand-new Epic's first spawn land in its freshly minted worktree;
 * once any transcript exists (or the hint is not a directory) the hint is ignored.
 *
 * Also refuses requests routed to a closed (`completed`) Epic, and keeps a per-session circuit
 * breaker: once a session is found unreachable, later requests are refused after ONE stat (is the
 * worktree dir still missing?) without re-running the restore git commands.
 *
 * Persona pin: an ok plan also carries `persona` — the body + `--model` this turn runs with. An
 * Epic with `agentSnapshotId` (stamped at mint, epicMint.cjs) builds them from that immutable
 * AgentSnapshot (claude/agentSnapshot.cjs), so a persona edit after mint never reaches it; an Epic
 * without one (minted before pinning, agentType-less, or whose snapshot file is gone/tampered)
 * keeps today's live read (agentModelResolve.cjs's resolveEpicModel, no per-turn body). Model
 * precedence with a snapshot: the Epic's own `model` override, then the snapshot's model, then
 * Settings / 'sonnet' — never left unpinned. Non-Claude agent CLIs get `persona: null`.
 *
 * Ops-root hazard (epicSpawnCwd.cjs): `execCwd` returned here is for the spawn cwd option ONLY;
 * ops reads/writes keep using the project `cwd` (projectRootOf / resolveProjectRoot).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { encodeCwd } = require('../util/encodeCwd.cjs');
const { projectRootOf } = require('../activeSessions.cjs');
const { readActiveIndex } = require('./epicMint.cjs');
const { resolveEpicSpawnCwd } = require('./epicSpawnCwd.cjs');
const { resolveEpicTranscriptPath } = require('./epicTranscriptPath.cjs');
const { isNonClaudeAgentCli } = require('../agent-cli/agentCliEvents.cjs');

/**
 * The persona (body + model) this turn runs with — see the header's "Persona pin".
 * @returns {{ source: 'snapshot'|'live', agentSnapshotId: string|null, body: string|null, model: string, snapshot?: any, snapshotMissing?: true } | null}
 */
function resolveTurnPersona(cwd, claudeSessionId, epic, deps, fallbackModel) {
  if (epic && isNonClaudeAgentCli(epic.agentCli)) return null;
  const modelResolve = require('../claude/agentModelResolve.cjs');
  const live = () => (deps.resolveEpicModel || modelResolve.resolveEpicModel)({ cwd, claudeSessionId, fallbackModel, deps });
  const id = epic && typeof epic.agentSnapshotId === 'string' && epic.agentSnapshotId ? epic.agentSnapshotId : null;
  if (!id) return { source: 'live', agentSnapshotId: null, body: null, model: live() };
  const readSnap = deps.readAgentSnapshotSync || require('../claude/agentSnapshot.cjs').readAgentSnapshotSync;
  let snap = null;
  try { snap = readSnap(cwd, id); } catch { snap = null; }
  if (!snap) return { source: 'live', agentSnapshotId: id, body: null, model: live(), snapshotMissing: true };
  const override = modelResolve.epicOverrideValue(epic, 'model');
  let model = override && override !== 'inherit' ? override : null;
  if (!model && typeof snap.model === 'string' && snap.model && snap.model !== 'inherit') model = snap.model;
  if (!model) {
    try { model = require('../claude/modelCatalog.cjs').readSettingsModel(cwd, deps) || null; } catch { model = null; }
  }
  return {
    source: 'snapshot',
    agentSnapshotId: id,
    body: typeof snap.body === 'string' && snap.body ? snap.body : null,
    model: model || fallbackModel || modelResolve.FALLBACK_MODEL,
    // The pinned snapshot itself: chatRunner reads gearBindsChat/loadout/tools/mcpServers/packs from it.
    snapshot: snap,
  };
}

/**
 * The `--model` an Epic turn launches with — the ONE resolver both views call (Chat:
 * chatRunner.cjs; Terminal: agents:resolve-epic-model in agentsIpc.cjs), so a pinned Epic's two
 * views agree. Pinned snapshot when present, else agentModelResolve.cjs's live resolveEpicModel.
 * Never throws; never returns an empty model. `fallbackModel` replaces the 'sonnet' floor.
 * @param {{ cwd: string, claudeSessionId: string, fallbackModel?: string, deps?: object }} opts
 * @returns {string}
 */
function resolveEpicTurnModel({ cwd, claudeSessionId, fallbackModel, deps = {} } = /** @type {any} */ ({})) {
  const modelResolve = require('../claude/agentModelResolve.cjs');
  try {
    const persona = resolveTurnPersona(cwd, claudeSessionId, findEpic(cwd, claudeSessionId, deps), deps, fallbackModel);
    if (persona && persona.model) return persona.model;
  } catch { /* fall through to the live read */ }
  return modelResolve.resolveEpicModel({ cwd, claudeSessionId, fallbackModel, deps });
}

/** Map<sessionId, { dir, message }> — sessions found unreachable; valid while `dir` stays missing. */
const unreachable = new Map();

function __resetForTests() {
  unreachable.clear();
}

function isDir(dir, statSync) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** True when refs/heads/<branch> exists in `gitCwd`. Never throws (unknown → true, keep old text). */
function defaultBranchExists(gitCwd, branch) {
  if (!gitCwd) return true;
  try {
    require('node:child_process').execFileSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: gitCwd, stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch (e) {
    // exit 1 = ref missing; anything else (no git, bad cwd) → unknown.
    return /** @type {any} */ (e)?.status !== 1;
  }
}

function projectRootOfSafe(cwd) {
  try { return projectRootOf(cwd); } catch { return cwd; }
}

/** The Epic record for a session id: active-index first, else a bounded scan of archived `<id>.json`. */
function findEpic(cwd, claudeSessionId, deps) {
  try {
    for (const s of Object.values((deps.readActiveIndex || readActiveIndex)(cwd).sessions || {})) {
      if (s && s.claudeSessionId === claudeSessionId) return s;
    }
  } catch { /* unreadable index → try archives */ }
  try {
    const { opsPath } = require('../opsOwnership.cjs');
    const dir = opsPath(cwd, 'prompt-sessions');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name === 'active-index.json') continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))?.session;
        if (s && s.claudeSessionId === claudeSessionId) return s;
      } catch { /* malformed archive */ }
    }
  } catch { /* no ops dir */ }
  return null;
}

/**
 * @param {{ cwd: string, claudeSessionId: string, fallbackResume?: boolean, deps?: object }} opts
 * @returns {{ ok: true, execCwd: string, useResume: boolean, transcriptPath: string|null, persona: ReturnType<typeof resolveTurnPersona> }
 *   | { ok: false, code: 'epic_closed'|'session_unreachable'|'spawn_cwd_missing', message: string }}
 */
function planEpicSpawn({ cwd, claudeSessionId, fallbackResume = false, worktreeDirHint, deps = {} } = {}) {
  const statSync = deps.statSync || fs.statSync;
  const epic = findEpic(cwd, claudeSessionId, deps);

  if (epic && epic.status === 'completed') {
    return {
      ok: false,
      code: 'epic_closed',
      message: `This Epic is closed (completed) — it no longer accepts requests. Start a new Epic instead of routing work into session ${claudeSessionId}.`,
    };
  }

  const brokenDir = epic?.worktree?.dir;
  const tripped = unreachable.get(claudeSessionId);
  if (tripped && !isDir(tripped.dir, statSync)) return { ok: false, code: 'session_unreachable', message: tripped.message };
  unreachable.delete(claudeSessionId);

  let useResume = !!fallbackResume;
  let resolved = null;
  try {
    resolved = resolveEpicTranscriptPath({ cwd, claudeSessionId, deps });
    useResume = !!resolved.existsAnywhere;
  } catch { /* keep the caller-supplied flag */ }

  // Turn-1 hint: no transcript anywhere yet and the freshly minted worktree exists → spawn there.
  if ((!resolved || !resolved.existsAnywhere) && typeof worktreeDirHint === 'string' && worktreeDirHint && isDir(worktreeDirHint, statSync)) {
    return { ok: true, execCwd: worktreeDirHint, useResume: false, transcriptPath: null, persona: resolveTurnPersona(cwd, claudeSessionId, epic, deps) };
  }

  let execCwd = (deps.resolveSpawnCwd || resolveEpicSpawnCwd)({ cwd, claudeSessionId, deps: { restore: true, readActiveIndex: deps.readActiveIndex, statSync: deps.statSync, restoreWorktree: deps.restoreWorktree } });

  // Non-Claude agent CLIs never write a Claude JSONL, so the reachability guard below never fires
  // for them. A recorded worktree that is still missing after the restore attempt must be refused
  // here, or the turn silently runs in the shared project checkout instead of the Epic's worktree.
  if (isNonClaudeAgentCli(epic?.agentCli) && brokenDir && !isDir(brokenDir, statSync)) {
    return {
      ok: false,
      code: 'spawn_cwd_missing',
      message: `Cannot spawn session ${claudeSessionId} (${epic.agentCli}): its worktree ${brokenDir} is gone and could not be re-attached. Recreate it (git worktree add "${brokenDir}" ${epic.worktree?.branch || '<sm-epic branch>'}) or start a new Epic — refusing to run in the shared project checkout.`,
    };
  }

  if (resolved && resolved.existsAnywhere) {
    const projectsDir = path.join(deps.homeDir || os.homedir(), '.claude', 'projects');
    // O(candidates × existingPaths); both are tiny. Candidate order: chosen execCwd, the worktree
    // top (a session may have started there before its record had a subdir), then project cwd.
    const findReachable = (dir) => {
      if (!isDir(dir, statSync)) return null;
      const home = path.join(projectsDir, encodeCwd(dir));
      return resolved.existingPaths.find((p) => path.dirname(p) === home) || null;
    };
    // The transcript may already live under the project encoding; spawning there writes back to
    // the directory it occupies, so nothing forks. `projectRootOf(cwd)` only contributes for a LIVE
    // worktree caller cwd (it returns a vanished worktree path unchanged, so it adds nothing there);
    // `epic.cwd`/`worktree.baseCwd` are not probed — the Epic is only found via the caller cwd, which
    // is already a candidate, so they could never change an outcome.
    let projectRoot = null;
    try { projectRoot = projectRootOf(cwd); } catch { /* unresolvable → skip */ }
    const candidates = [...new Set([execCwd, brokenDir, cwd, projectRoot].filter((d) => typeof d === 'string' && d))];
    let reachableDir = null;
    for (const dir of candidates) {
      if (findReachable(dir)) { reachableDir = dir; break; }
    }
    if (reachableDir) {
      execCwd = reachableDir;
      unreachable.delete(claudeSessionId);
    } else {
      // Name a directory that would actually work: an existing candidate is only worth naming if
      // its encoding owns a transcript, which none did — so name the recorded worktree checkout.
      const missing = brokenDir || execCwd;
      const wt = epic?.worktree;
      const recovery = wt?.status === 'merged'
        ? `That checkout was removed when the Epic was merged to main and its ${wt.branch || 'sm-epic/*'} branch was deleted, so it cannot be recreated. Start a new Epic.`
        : (wt?.branch && !(deps.branchExists || defaultBranchExists)(wt.baseCwd || projectRootOfSafe(cwd), wt.branch))
          ? `The checkout is gone and its ${wt.branch} branch was deleted, so it cannot be re-attached as-is. Recreate the branch from its last commit (git branch ${wt.branch} <sha> — find the SHA via a tag, \`git log --all --oneline\` or \`git fsck --lost-found\`), then git worktree add "${missing}" ${wt.branch}; or start a new Epic.`
          : `The checkout is gone and could not be re-attached (it may have been swept from its temp/state directory). Recreate it (git worktree add "${missing}" ${wt?.branch || '<sm-epic branch>'}) or start a new Epic.`;
      const message =
        `Session ${claudeSessionId} cannot be resumed: its transcript is at ${resolved.existingPaths[0]}, ` +
        `which the CLI only finds when run from ${missing}. ${recovery}`;
      unreachable.set(claudeSessionId, { dir: missing, message });
      return { ok: false, code: 'session_unreachable', message };
    }
  }

  if (!isDir(execCwd, statSync)) {
    return {
      ok: false,
      code: 'spawn_cwd_missing',
      message: `Cannot spawn session ${claudeSessionId}: directory ${execCwd} does not exist. Pass the Epic's project cwd (the project root, not a removed worktree path) as the caller cwd.`,
    };
  }

  return { ok: true, execCwd, useResume, transcriptPath: resolved?.path ?? null, persona: resolveTurnPersona(cwd, claudeSessionId, epic, deps) };
}

module.exports = { planEpicSpawn, resolveTurnPersona, resolveEpicTurnModel, __resetForTests };
