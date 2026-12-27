'use strict';

/**
 * epicPurge.cjs — the ONE way an Epic's data leaves this machine: a human-only
 * purge. Keep-forever stays the default retention for every namespace; this is
 * the single, explicit exception (session-manager-operations/AGENTS.md).
 *
 * purgeEpic({ cwd, epicId, authority }) removes, in order:
 *   1. CLI JSONL (~/.claude/projects/<enc>/<sid>.jsonl + its <sid>/ subagent dir,
 *      every candidate epicTranscriptPath.cjs knows) and a non-Claude agent-CLI
 *      transcript (agentCliSessionStore.transcriptPathFor).
 *      Chat folders: file-history/<id>/, session-env/<id>/ and tasks/<id>/ in ~/.claude and
 *      artifact-staging/<id>/ in the app's state folder (schedulerPaths.worktreeBase()),
 *      for the Epic id and the chat id.
 *      Job transcripts, also under ~/.claude/projects: the whole folder of each job's
 *      worktree (today's place and the earlier one in /tmp, computed, never listed),
 *      and <id>.jsonl + <id>/ of runs, mission rounds and investigations in the project
 *      folder.
 *      Job folders: file-history/<id>/, session-env/<id>/ and tasks/<id>/ in ~/.claude for the
 *      session id of each run, mission round and investigation, and the staging folder for
 *      published files, artifact-staging/<run id>-<slug>/, of each of the Epic's slugs, also
 *      when the run folder is gone. Those of a run that belongs to another project stay.
 *      The ids come from the run files, so all of these go before step 2.
 *   2. Run logs: every `<slug>.*` file and `root-cause-<slug>.md` of the Epic's slugs in
 *      every folder of the scheduler runs dir, with or without a meta.json: logs, records,
 *      patches, investigation files, and each mission round's `<slug>.round-<n>.*`. The
 *      slugs come from the queue, the history, and the Epic's PRD files, archived ones
 *      included. A run whose records (round records too) name another project keeps all
 *      its files; a run with no record that names a project counts as this project's.
 *   3. History rows: the Epic's rows in the project history shard and the legacy
 *      global history file (queueHistory.cjs).                    writer 'scheduler'
 *      Exchanges rows: the chat's rows (what the human wrote, what the agent
 *      answered) in prompt-sessions/exchanges.jsonl and the old global store
 *      (exchanges.cjs removeSessionExchanges). A failure here stops the purge
 *      while the index row still exists, so it can be run again.  writer 'epics'
 *      Notes on Home: every item linked to the Epic in needs-you.json, in the scheduler
 *      home (needsYouStore.cjs removeEpicItems). A failure here stops the purge the same way.
 *      Prompts typed in the Terminal view: the session's rows in ~/.claude/history.jsonl and
 *      the pasted texts only they name (cliPromptHistory.cjs). Automatic reports and waiting
 *      messages: its entries in chat-reports.json and held-scheduler-turns.json, in the
 *      scheduler home (chatReportStore.cjs, heldSchedulerTurns.cjs). Replies between it and
 *      other projects in pending-replies.json (pendingReplies.cjs); one still waiting is then
 *      never sent. A failure in any of these stops the purge the same way.
 *   4. PRD sources + outcome records: scheduler/epics/<epicId>/ (prdOutcomeRecord.cjs
 *      layout), plan-records/<epicId>/, and the mission records (brief, round notes,
 *      evidence) in scheduler/missions/<epicId>/ (missionStore.cjs). writer 'scheduler'
 *      Published artifacts: artifacts/<epicId>/ (artifactStore.cjs), pinned
 *      entries included — a purge removes everything.            writer 'artifacts'
 *   5. Event log: events/<epicId>/ (epicEventLog.cjs).           writer 'event-log'
 *      Steps 4 and 5 also remove artifacts/<chat id>/ and events/<chat id>/: older
 *      sessions stored both under their chat's id (claudeSessionId).
 *   6. Agent-snapshot refs: the Epic's pinned agents/snapshots/<id>.json when no
 *      other Epic or queue row still references it (agentSnapshot.cjs). writer 'agents'
 *   7. Pasted images: each file directly inside prompt-sessions/attachments/ that this
 *      Epic's own texts name (its JSON, index row + events, conversation file) and no
 *      other session's texts name. They go before the texts that name them, so a purge
 *      that fails half way still finds them when it runs again.
 *      The conversation: prompt-sessions/transcripts/<epicId>.jsonl + .md
 *      (promptSessionTranscript.cjs).
 *      Archived transcript prompt-sessions/transcripts-archive/<epicId>.jsonl.gz,
 *      the Epic JSON prompt-sessions/<epicId>.json (and any archive JSON whose
 *      session.id is this Epic), and the active-index row + events, leaving only a
 *      content-free tombstone (an ISO time) so a stale renderer cannot resurrect it.
 *                                                                  writer 'epics'
 * then appends ONE audit record { kind: 'epic_purged', epicId, at } (auditLog.cjs,
 * which also stamps its usual pid/ppid caller context) — never a title, prompt or
 * any content.
 *
 * Every ops-root delete goes through assertOpsWrite with the namespace's owning
 * writer (single-writer law, opsOwnership.cjs). Refusals return
 * { ok: false, code, error } and touch nothing:
 *   - not_human: `authority` is not PURGE_AUTHORITY_IPC (the purge IPC handler,
 *     the only caller a human press reaches).
 *   - invalid_epic_id: unsafe id.
 *   - epic_running: a queue row of this Epic is `running`.
 *
 * purgeEpic({ cwd, epicId, dryRun: true }) walks the same seven steps and
 * returns every artifact it WOULD remove — { ok, dryRun: true, artifacts:
 * [{ kind, path }], counts: { <kind>: n }, total, removed: [] } — deleting and
 * writing nothing (no tombstone, no audit record). A dry run needs no
 * `authority` (scripts/purge-dry-run.cjs calls it read-only); a real purge still
 * refuses anything but PURGE_AUTHORITY_IPC. A real purge returns the same
 * artifacts/counts/total for what it actually removed. Artifact kinds:
 * PURGE_ARTIFACT_KINDS.
 *
 * Not removed, on purpose:
 *   - queue.json rows: the live scheduler owns that file in memory. A terminal row ages
 *     into history on the next reconcile; a pending row whose PRD source is gone is skipped.
 *   - git data: commits, branches, refs/sm-*, and records committed under reviews/validation/.
 *   - definition-of-done reports (`definition-of-done-<key>.md` in a run folder): they are
 *     per batch, not per session, and list slugs and check results.
 *   - usage totals in history-rollup.jsonl.
 *   - the audit log (a security trace).
 *   - Tasks, notes and other sessions that mention the session.
 *   - transcripts of earlier attempts of a job whose run record is already gone: nothing
 *     names them any more.
 *   - ambient-audit.jsonl and ambient-audit.1.jsonl (spoken and typed Ambient text): their rows
 *     carry no session id, so none can be matched to a session. The log rolls over at 1 MB.
 *   - files with ids or consent records only: external-refs.json, task-switches.json,
 *     video-script-runs.json, video-script-switches.json, remote-services.json, and the error
 *     logs in the ops folder logs/.
 *   - ~/.claude/tasks/session-<first 8 characters of an id>/ (the agent's own to-do items): so
 *     few characters do not prove whose folder it is.
 *   - chat-reports.json.corrupt and held-scheduler-turns.json.corrupt: copies that a store sets
 *     aside only when its own file is broken.
 *   - pending-settles.json: at most one app-made message per session that waits to be sent. The
 *     next settle run finds no session and forgets it, so nothing is sent.
 */

const fs = require('node:fs');
const path = require('node:path');
const opsOwnership = require('../opsOwnership.cjs');
const { opsPath, parseOpsPath } = opsOwnership;
const atomicFs = require('../util/atomicFs.cjs');

/** The purge IPC handler's authority token — the only accepted `authority`. */
const PURGE_AUTHORITY_IPC = 'ipc:promptSessions:purge-epic';

/** Every artifact kind a purge can remove, in purge order. */
const PURGE_ARTIFACT_KINDS = Object.freeze([
  'cli-transcript', 'chat-folder', 'job-transcript', 'job-folder', 'run-log', 'history-rows', 'exchange-rows', 'home-note',
  'prompt-history', 'pasted-text', 'scheduler-messages', 'held-replies',
  'prd-sources', 'plan-records', 'mission-record', 'artifacts', 'event-log', 'agent-snapshot', 'pasted-image', 'conversation',
  'archived-transcript', 'epic-json', 'index-row',
]);

const EPIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** A slug that is one plain path segment; slugs are stored data and become folder names here. */
const SLUG_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** The folders in ~/.claude that hold one sub-folder per session id. */
const CLAUDE_SESSION_DIRS = Object.freeze(['file-history', 'session-env', 'tasks']);
/** A job's staging folder: the run id (scheduler.cjs pickRunDir), then the slug. */
const JOB_STAGING_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(.+)$/;
/** Where job worktrees lived before schedulerPaths.persistentWorktreeBase(). Only ever encoded, never opened. */
const EARLIER_JOB_WORKTREE_ROOT = '/tmp/session-manager-job-worktrees';
/** The scheduler's own line in an investigation log; one per investigation appended to it. */
const PROBE_SESSION_RE = /^\[scheduler\] sessionId=(\S+)\s*$/gm;
/** After the slug: a finished mission round's record (scheduler.cjs rotateMissionRoundFiles). */
const ROUND_META_RE = /^\.round-.+\.meta\.json$/;
/** The record that says a run of `<slug>` is in this folder; a round's or an investigation's says nothing new. */
const RUN_OWNER_RE = /^(.+)\.(?:meta|supervisor)\.json$/;
const NOT_AN_OWNER_RE = /\.(?:round-[^.]+(?:\.\d+)?|investigation)$/;
const DOD_REPORT_RE = /^definition-of-done-.*\.md$/;
const ROOT_CAUSE_RE = /^root-cause-(.+)\.md$/;

function refuse(code, error) {
  return { ok: false, code, error };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

/**
 * The purge's running ledger. `dryRun` true = record only, never touch disk.
 * @param {boolean} dryRun
 */
function makeLedger(dryRun) {
  /** @type {{ kind: string, path: string }[]} */
  const artifacts = [];
  return {
    dryRun,
    artifacts,
    add(kind, p) { artifacts.push({ kind, path: p }); },
    /** A dry run removes nothing, so a path two runs share must not be listed twice. */
    has(p) { return artifacts.some((a) => a.path === p); },
  };
}

/**
 * Remove `p` (file or dir, recursive) and record it as `kind`. Inside an ops root
 * the owning writer is asserted first. A dry-run ledger only records. Returns true
 * when something was (or would be) removed.
 */
function removeOwned(p, writer, kind, ledger) {
  if (!exists(p) || (ledger.dryRun && ledger.has(p))) return false;
  if (parseOpsPath(p).inOps) opsOwnership.assertOpsWrite(p, writer);
  if (!ledger.dryRun) fs.rmSync(p, { recursive: true, force: true });
  ledger.add(kind, p);
  return true;
}

/** The project queue shard's jobs (raw rows; [] when absent/unreadable). */
function readProjectJobs(cwd) {
  try {
    const { projectQueuePath } = require('../scheduler/queueStore.cjs');
    const data = readJson(projectQueuePath(cwd));
    return data && Array.isArray(data.jobs) ? data.jobs.filter((j) => j && typeof j === 'object') : [];
  } catch {
    return [];
  }
}

function rowIsEpic(row, epicId) {
  return !!row && typeof row === 'object' && (row.epicId === epicId || row.sourcePromptId === epicId);
}

/** History files in play for this project: its shard + the legacy global file. */
function historyFiles(cwd) {
  const out = [];
  try { out.push(require('../scheduler/queueStore.cjs').projectHistoryPath(cwd)); } catch { /* unusable cwd */ }
  try { out.push(require('../scheduler/queueHistory.cjs').historyPath()); } catch { /* no scheduler home */ }
  return [...new Set(out)];
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n'); } catch { return null; }
}

/** Names of the `.md` files under `dir`, at any depth, without the extension; links are not followed. */
function mdNamesUnder(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; /* no such dir */ }
  return entries.flatMap((e) => {
    if (e.isDirectory()) return mdNamesUnder(path.join(dir, e.name));
    return e.name.endsWith('.md') ? [e.name.slice(0, -3)] : [];
  });
}

/** Slugs this Epic ran: queue rows, history rows, and its PRD sources, archived ones too. */
function collectSlugs(cwd, epicId, jobs) {
  const slugs = new Set();
  for (const j of jobs) if (rowIsEpic(j, epicId) && typeof j.slug === 'string') slugs.add(j.slug);
  for (const file of historyFiles(cwd)) {
    for (const line of readLines(file) || []) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (rowIsEpic(row, epicId) && typeof row.slug === 'string') slugs.add(row.slug);
    }
  }
  try {
    for (const name of fs.readdirSync(opsPath(cwd, 'scheduler', 'epics', epicId, 'prds'))) {
      if (name.endsWith('.md')) slugs.add(name.slice(0, -3));
    }
  } catch { /* no PRD dir */ }
  for (const slug of mdNamesUnder(opsPath(cwd, 'scheduler', 'epics', epicId, 'prds-archived'))) slugs.add(slug);
  return slugs;
}

/** Rewrite each history file without the Epic's rows (rows of its slugs count too). */
function purgeHistoryRows(cwd, epicId, slugs, ledger) {
  for (const file of historyFiles(cwd)) {
    const lines = readLines(file);
    if (!lines) continue;
    const keep = [];
    let dropped = 0;
    for (const line of lines) {
      if (!line.trim()) continue;
      let row = null;
      try { row = JSON.parse(line); } catch { /* keep a torn line untouched */ }
      if (row && (rowIsEpic(row, epicId) || (typeof row.slug === 'string' && slugs.has(row.slug) && !row.epicId))) {
        dropped += 1;
        continue;
      }
      keep.push(line);
    }
    if (!dropped) continue;
    if (parseOpsPath(file).inOps) opsOwnership.assertOpsWrite(file, 'scheduler');
    if (!ledger.dryRun) atomicFs.writeTextAtomicSync(file, keep.length ? `${keep.join('\n')}\n` : '');
    ledger.add('history-rows', file);
  }
}

/** Remove the chat's exchanges rows; rejects when that fails, which stops the purge. */
async function purgeExchangeRows(cwd, sid, ledger) {
  const { removeSessionExchanges } = require('../../exchanges.cjs');
  const { files } = await removeSessionExchanges({ cwd, sessionId: sid, dryRun: ledger.dryRun });
  for (const file of files) ledger.add('exchange-rows', file);
}

/** Remove the Epic's notes on Home; rejects when that fails, which stops the purge. */
async function purgeHomeNotes(cwd, epicId, ledger) {
  const { removeEpicItems } = require('../feedback-remote/needsYouStore.cjs');
  const { removed, file } = await removeEpicItems({ cwd, epicId, dryRun: ledger.dryRun });
  if (removed > 0) ledger.add('home-note', file);
}

/** Remove the prompts typed in the Terminal view; rejects when that fails, which stops the purge. */
async function purgePromptHistory(ids, ledger) {
  const { removeSessionPrompts } = require('../claude/cliPromptHistory.cjs');
  const { rows, file, pastes } = await removeSessionPrompts({ ids, dryRun: ledger.dryRun });
  if (rows > 0) ledger.add('prompt-history', file);
  for (const paste of pastes) ledger.add('pasted-text', paste);
}

/** Remove the session's reports, held messages and replies; throws when that fails, which stops the purge. */
function purgeStoredMessages(cwd, ids, ledger) {
  const { dryRun } = ledger;
  const record = (kind, { removed, file }) => { if (removed > 0) ledger.add(kind, file); };
  record('scheduler-messages', require('./chatReportStore.cjs').removeForSession({ ids, dryRun }));
  record('scheduler-messages', require('../scheduler/heldSchedulerTurns.cjs').removeForSession({ ids, dryRun }));
  const isOther = otherProjectTest(cwd);
  record('held-replies', require('../feedback-remote/pendingReplies.cjs')
    .removeForSession({ ids, isThisProject: (dir) => !isOther(dir), dryRun }));
}

/** The scheduler runs dir, or null when there is no scheduler home. */
function runsDirOrNull() {
  try { return require('../scheduler/schedulerPaths.cjs').runsDir(); } catch { return null; }
}

/** (folder) => true when it is another project than `cwd`: another queue file, whatever the spelling. */
function otherProjectTest(cwd) {
  const { queueFileKey, projectQueuePath } = require('../scheduler/queueStore.cjs');
  const keyOf = (dir) => { try { return queueFileKey(projectQueuePath(dir)); } catch { return null; } };
  const own = keyOf(cwd);
  return (dir) => typeof dir === 'string' && dir !== '' && dir !== cwd && keyOf(dir) !== own;
}

/**
 * The files of `slugs` among one run folder's `names`: slug → file names. A file belongs
 * to the longest slug before one of its dots; a run of another slug in the same folder
 * (`a.b` beside `a`) keeps its own files. Definition-of-done reports belong to no slug.
 * @returns {Map<string, string[]>}
 */
function runFilesBySlug(names, slugs) {
  const others = new Set();
  for (const name of names) {
    const owner = (RUN_OWNER_RE.exec(name) || [])[1];
    if (owner && !slugs.has(owner) && !NOT_AN_OWNER_RE.test(owner)) others.add(owner);
  }
  const slugOf = (name) => {
    if (DOD_REPORT_RE.test(name)) return null;
    const rootCause = ROOT_CAUSE_RE.exec(name);
    if (rootCause && slugs.has(rootCause[1])) return rootCause[1];
    for (let dot = name.lastIndexOf('.'); dot > 0; dot = name.lastIndexOf('.', dot - 1)) {
      const slug = name.slice(0, dot);
      if (slugs.has(slug)) return slug;
      if (others.has(slug)) return null;
    }
    return null;
  };
  const found = new Map();
  for (const name of names) {
    const slug = slugOf(name);
    if (slug === null) continue;
    if (!found.has(slug)) found.set(slug, []);
    found.get(slug).push(name);
  }
  return found;
}

/**
 * One pass over the run folders, one directory read each; removes nothing. For the runs of `slugs`:
 *   sessions — { id, execCwd } of each run, mission round and investigation; the id is safe as a
 *              path segment, execCwd is unchecked stored data
 *   files    — every file of those runs
 *   foreign  — `<run id>-<slug>` of each run whose records name another project; such a run is
 *              in neither list above
 */
function collectJobRuns(cwd, slugs) {
  /** @type {{ sessions: { id: string, execCwd: unknown }[], files: string[], foreign: Set<string> }} */
  const out = { sessions: [], files: [], foreign: new Set() };
  const addSession = (id, execCwd) => {
    if (typeof id === 'string' && EPIC_ID_RE.test(id)) out.sessions.push({ id, execCwd });
  };
  const runsDir = slugs.size ? runsDirOrNull() : null;
  if (!runsDir) return out;
  let runDirs = [];
  try { runDirs = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return out; }
  const isOtherProject = otherProjectTest(cwd);
  for (const { name: runId } of runDirs) {
    const dir = path.join(runsDir, runId);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; /* vanished */ }
    for (const [slug, own] of runFilesBySlug(names, slugs)) {
      const record = (name) => (own.includes(name) && readJson(path.join(dir, name))) || {};
      const meta = record(`${slug}.meta.json`);
      const supervisor = record(`${slug}.supervisor.json`);
      const rounds = own.filter((name) => ROUND_META_RE.test(name.slice(slug.length))).map(record);
      const records = [meta, supervisor, ...rounds];
      if ([...records, record(`${slug}.investigation.supervisor.json`)].some((x) => isOtherProject(x.cwd))) {
        out.foreign.add(`${runId}-${slug}`);
        continue;
      }
      for (const { sessionId } of records) addSession(sessionId, supervisor.execCwd);
      if (own.includes(`${slug}.investigation.log`)) {
        // A read error stops the purge here, with every file in place.
        const log = fs.readFileSync(path.join(dir, `${slug}.investigation.log`), 'utf8');
        for (const [, id] of log.matchAll(PROBE_SESSION_RE)) addSession(id, null);
      }
      for (const name of own) out.files.push(path.join(dir, name));
    }
  }
  return out;
}

/** What the jobs left under ~/.claude/projects: their worktrees' folders, and their sessions in other folders. */
function purgeJobTranscripts(cwd, slugs, sessions, ledger) {
  if (!slugs.size) return;
  const { worktreeDirFor } = require('../git/jobWorktree.cjs');
  const { encodeCwd } = require('../util/encodeCwd.cjs');
  const projectsDir = require('../scheduler/schedulerPaths.cjs').claudeProjectsDir();
  const folderOf = (dir) => path.join(projectsDir, encodeCwd(dir));

  const jobFolders = new Set();
  for (const slug of slugs) {
    if (!SLUG_SEGMENT_RE.test(slug)) continue;
    const dir = worktreeDirFor(cwd, slug);
    jobFolders.add(folderOf(dir));
    jobFolders.add(folderOf(path.join(EARLIER_JOB_WORKTREE_ROOT, path.basename(path.dirname(dir)), slug)));
  }
  for (const folder of jobFolders) removeOwned(folder, null, 'job-transcript', ledger);

  for (const { id, execCwd } of sessions) {
    const folders = new Set([folderOf(cwd)]);
    if (typeof execCwd === 'string' && path.isAbsolute(execCwd)) folders.add(folderOf(execCwd));
    for (const folder of folders) {
      if (jobFolders.has(folder)) continue; // went whole above
      removeOwned(path.join(folder, `${id}.jsonl`), null, 'job-transcript', ledger);
      removeOwned(path.join(folder, id), null, 'job-transcript', ledger);
    }
  }
}

/** Remove file-history/<id>/, session-env/<id>/ and tasks/<id>/ in ~/.claude; `id` is checked by the caller. */
function removeClaudeSessionDirs(id, kind, ledger) {
  const { claudeHome } = require('../scheduler/schedulerPaths.cjs');
  for (const name of CLAUDE_SESSION_DIRS) removeOwned(path.join(claudeHome(), name, id), null, kind, ledger);
}

/** Where the folders for published files are. Not artifactStore.stagingDirFor: that one creates the folder. */
function artifactStagingRoot() {
  return path.join(require('../scheduler/schedulerPaths.cjs').worktreeBase(), 'artifact-staging');
}

/** The folders named after the jobs' sessions, and the jobs' staging folders. */
function purgeJobFolders(slugs, { sessions, foreign }, ledger) {
  for (const id of new Set(sessions.map((s) => s.id))) removeClaudeSessionDirs(id, 'job-folder', ledger);

  if (!slugs.size) return;
  const stagingRoot = artifactStagingRoot();
  let names = [];
  try { names = fs.readdirSync(stagingRoot); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  for (const name of names) {
    // scheduler.cjs jobArtifactRunId uses a hash for a name the store refuses. Normal slugs
    // never reach that case, so such a folder is not looked for.
    const slug = (JOB_STAGING_RE.exec(name) || [])[1];
    if (!slug || !slugs.has(slug) || foreign.has(name)) continue;
    removeOwned(path.join(stagingRoot, name), null, 'job-folder', ledger);
  }
}

/** The run files collectJobRuns found, then each run folder that is empty without them. */
function purgeRunLogs(files, ledger) {
  for (const f of files) removeOwned(f, 'scheduler', 'run-log', ledger);
  if (ledger.dryRun) return;
  for (const dir of new Set(files.map((f) => path.dirname(f)))) {
    try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* not empty / gone */ }
  }
}

/** CLI JSONL (+ <sid>/ subagent dir) at every candidate location, and a non-Claude transcript. */
function purgeCliTranscripts(cwd, sid, ledger) {
  const { resolveEpicTranscriptPath } = require('./epicTranscriptPath.cjs');
  const { candidates } = resolveEpicTranscriptPath({ cwd, claudeSessionId: sid });
  for (const file of candidates) {
    removeOwned(file, null, 'cli-transcript', ledger);
    const sideDir = file.replace(/\.jsonl$/, '');
    if (sideDir !== file) removeOwned(sideDir, null, 'cli-transcript', ledger);
  }
  try {
    const file = require('../agent-cli/agentCliSessionStore.cjs').transcriptPathFor(sid);
    removeOwned(file, null, 'cli-transcript', ledger);
  } catch { /* no agent-cli store / invalid id */ }
}

/** The folders named after each of `ids` (checked by the caller) in ~/.claude and the app's state folder. */
function purgeChatFolders(ids, ledger) {
  for (const id of ids) {
    removeClaudeSessionDirs(id, 'chat-folder', ledger);
    removeOwned(path.join(artifactStagingRoot(), id), null, 'chat-folder', ledger);
  }
}

/** Snapshot ids still referenced by any OTHER Epic (index rows, archive JSONs) or queue row. */
function snapshotRefsElsewhere(cwd, epicId, sessions, jobs) {
  const refs = new Set();
  for (const [id, s] of Object.entries(sessions)) {
    if (id !== epicId && s && typeof s.agentSnapshotId === 'string') refs.add(s.agentSnapshotId);
  }
  for (const j of jobs) {
    if (!rowIsEpic(j, epicId) && typeof j.agentSnapshotId === 'string') refs.add(j.agentSnapshotId);
  }
  for (const { session } of archiveJsons(cwd)) {
    if (session && session.id !== epicId && typeof session.agentSnapshotId === 'string') refs.add(session.agentSnapshotId);
  }
  return refs;
}

/** prompt-sessions/*.json (minus active-index.json), parsed; `session` unwrapped. */
function archiveJsons(cwd) {
  const dir = opsPath(cwd, 'prompt-sessions');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'active-index.json') continue;
    const file = path.join(dir, name);
    const parsed = readJson(file);
    const session = parsed && typeof parsed === 'object'
      ? (parsed.session && typeof parsed.session === 'object' ? parsed.session : parsed)
      : null;
    out.push({ file, name, session });
  }
  return out;
}

const ATTACHMENT_REF_RE = /prompt-sessions[\\/]attachments[\\/]/g;
/** What may follow a file name when the text really names a longer file or a sub-folder. */
const NAME_GOES_ON_RE = /^(?:[\p{L}\p{N}_/-]|\.[\p{L}\p{N}])/u;

/** Regular files directly inside prompt-sessions/attachments/ (no folders, no links), longest name first. */
function attachmentNames(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isFile()).map((e) => e.name).sort((a, b) => b.length - a.length);
}

/**
 * Add to `found` every one of `names` that `text` names by its attachments path.
 * Only listed names are matched, so spaces work and `../x` can never be picked.
 * `loose` (used to KEEP files) also counts a name that may be part of a longer one.
 */
function addNamedAttachments(text, names, found, { loose = false } = {}) {
  for (const ref of text.matchAll(ATTACHMENT_REF_RE)) {
    const start = ref.index + ref[0].length;
    for (const name of names) {
      if (!text.startsWith(name, start)) continue;
      if (loose) { found.add(name); continue; }
      const end = start + name.length;
      if (NAME_GOES_ON_RE.test(text.slice(end, end + 4))) continue;
      found.add(name);
      break;
    }
  }
}

/** Every string inside a parsed JSON value. */
function stringsIn(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) stringsIn(v, out);
  return out;
}

/** The strings of a JSON text; the text itself when it does not parse. */
function jsonStrings(raw) {
  try { return stringsIn(JSON.parse(raw)); } catch { return [raw]; }
}

/**
 * The texts of one session file that may name an attachment. A missing file has none;
 * any other read error rejects, because an unread text could name a shared image.
 */
async function attachmentTexts(file) {
  let raw;
  try { raw = await fs.promises.readFile(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  if (!raw.includes('attachments')) return [];
  if (file.endsWith('.jsonl')) return raw.split('\n').filter((l) => l.includes('attachments')).flatMap(jsonStrings);
  return file.endsWith('.json') ? jsonStrings(raw) : [raw];
}

/** The active index's strings, split into this Epic's (row + events) and everyone else's. */
function indexTexts(cwd, epicId) {
  const { activeIndexPath } = require('./epicMint.cjs');
  const own = [];
  const others = [];
  let raw;
  try { raw = fs.readFileSync(activeIndexPath(cwd), 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { own, others };
    throw e;
  }
  let index;
  try { index = JSON.parse(raw); } catch { return { own, others: [raw] }; }
  for (const map of [index && index.sessions, index && index.events]) {
    for (const [id, value] of Object.entries(map || {})) stringsIn(value, id === epicId ? own : others);
  }
  return { own, others };
}

/** Paths of the pasted images only this Epic's texts name. Reads one file at a time; removes nothing. */
async function collectPastedImages(cwd, epicId, ownJsonFiles, conversationFiles) {
  const dir = opsPath(cwd, 'prompt-sessions', 'attachments');
  const names = attachmentNames(dir);
  if (!names.length) return [];

  const index = indexTexts(cwd, epicId);
  const mine = new Set();
  for (const text of index.own) addNamedAttachments(text, names, mine);
  for (const file of [...ownJsonFiles, ...conversationFiles]) {
    for (const text of await attachmentTexts(file)) addNamedAttachments(text, names, mine);
  }
  if (!mine.size) return [];

  const candidates = [...mine];
  const shared = new Set();
  for (const text of index.others) addNamedAttachments(text, candidates, shared, { loose: true });
  const otherFiles = archiveJsons(cwd).map((a) => a.file).filter((f) => !ownJsonFiles.includes(f));
  const transcripts = path.dirname(conversationFiles[0]);
  let transcriptNames = [];
  try { transcriptNames = fs.readdirSync(transcripts); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  const known = new Set(transcriptNames);
  for (const name of transcriptNames) {
    // The .md is a rendering of its .jsonl: read it only when it stands alone.
    const isText = name.endsWith('.jsonl') || (name.endsWith('.md') && !known.has(`${name.slice(0, -3)}.jsonl`));
    const file = path.join(transcripts, name);
    if (isText && !conversationFiles.includes(file)) otherFiles.push(file);
  }
  for (const file of otherFiles) {
    for (const text of await attachmentTexts(file)) addNamedAttachments(text, candidates, shared, { loose: true });
  }
  return candidates.filter((name) => !shared.has(name)).sort().map((name) => path.join(dir, name));
}

/** Drop the index row + events, record a content-free tombstone (writer 'epics'). */
async function purgeIndexRow(cwd, epicId, ledger) {
  const { activeIndexPath, readActiveIndex, withPathLock } = require('./epicMint.cjs');
  const file = activeIndexPath(cwd);
  if (ledger.dryRun) {
    // Read-only: no lock, no tombstone — list the file only when it holds this Epic.
    const index = readActiveIndex(cwd);
    if (exists(file) && (Object.prototype.hasOwnProperty.call(index.sessions, epicId)
      || Object.prototype.hasOwnProperty.call(index.events, epicId))) {
      ledger.add('index-row', file);
    }
    return;
  }
  await withPathLock(file, () => {
    if (!exists(file)) return;
    const index = readActiveIndex(cwd);
    delete index.sessions[epicId];
    delete index.events[epicId];
    index.tombstones[epicId] = new Date().toISOString();
    opsOwnership.assertOpsWrite(file, 'epics');
    atomicFs.writeJsonAtomicSync(file, index, { newline: false });
    ledger.add('index-row', file);
  });
}

/** { artifacts, counts, total } from a ledger; counts has every kind (0 when none). */
function summarize(ledger) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const k of PURGE_ARTIFACT_KINDS) counts[k] = 0;
  for (const a of ledger.artifacts) counts[a.kind] = (counts[a.kind] || 0) + 1;
  return { artifacts: ledger.artifacts, counts, total: ledger.artifacts.length };
}

/**
 * purgeEpic({ cwd, epicId, authority, dryRun }) →
 *   Promise<{ ok: true, dryRun, artifacts, counts, total, removed: string[] } | { ok: false, code, error }>.
 */
async function purgeEpic({ cwd, epicId, authority, dryRun = false } = /** @type {any} */ ({})) {
  const isDryRun = dryRun === true;
  if (!isDryRun && authority !== PURGE_AUTHORITY_IPC) {
    return refuse('not_human', 'epicPurge: only the purge IPC handler (a human press) may purge an Epic');
  }
  if (typeof epicId !== 'string' || !EPIC_ID_RE.test(epicId)) {
    return refuse('invalid_epic_id', `epicPurge: invalid epicId "${epicId}"`);
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    return refuse('invalid_cwd', 'epicPurge: cwd must be an absolute path');
  }

  const jobs = readProjectJobs(cwd);
  if (jobs.some((j) => rowIsEpic(j, epicId) && j.status === 'running')) {
    return refuse('epic_running', `epicPurge: Epic ${epicId} has a running job — stop it first`);
  }

  const { readActiveIndex } = require('./epicMint.cjs');
  const sessions = readActiveIndex(cwd).sessions;
  const ownArchives = archiveJsons(cwd).filter(({ name, session }) => name === `${epicId}.json` || (session && session.id === epicId));
  const row = (Object.prototype.hasOwnProperty.call(sessions, epicId) && sessions[epicId])
    || (ownArchives.find((a) => a.session) || {}).session
    || {};
  const sid = typeof row.claudeSessionId === 'string' && row.claudeSessionId ? row.claudeSessionId : epicId;
  // Names its folders may carry. The chat id is stored data, so check it before it becomes a path.
  const folderIds = sid !== epicId && EPIC_ID_RE.test(sid) ? [epicId, sid] : [epicId];
  const snapshotId = typeof row.agentSnapshotId === 'string' ? row.agentSnapshotId : null;

  const { transcriptPathFor, transcriptMarkdownPathFor } = require('../../promptSessionTranscript.cjs');
  const conversationFiles = [transcriptPathFor(cwd, epicId), transcriptMarkdownPathFor(cwd, epicId)];
  // Before anything is removed: a read that fails here stops the purge with every file in place.
  const pastedImages = await collectPastedImages(cwd, epicId, ownArchives.map((a) => a.file), conversationFiles);

  const slugs = collectSlugs(cwd, epicId, jobs);
  const jobRuns = collectJobRuns(cwd, slugs);

  const ledger = makeLedger(isDryRun);

  // 1. CLI transcripts — before the index row goes, since the candidate list reads it.
  purgeCliTranscripts(cwd, sid, ledger);
  purgeChatFolders(folderIds, ledger);
  // 1b. Job transcripts and job folders — before the run files that name them.
  purgeJobTranscripts(cwd, slugs, jobRuns.sessions, ledger);
  purgeJobFolders(slugs, jobRuns, ledger);

  // 2-3. Run logs + history rows (scheduler), exchanges rows (epics), notes on Home, typed
  //      prompts, reports, held messages and replies.
  purgeRunLogs(jobRuns.files, ledger);
  purgeHistoryRows(cwd, epicId, slugs, ledger);
  await purgeExchangeRows(cwd, sid, ledger);
  await purgeHomeNotes(cwd, epicId, ledger);
  await purgePromptHistory(folderIds, ledger);
  purgeStoredMessages(cwd, folderIds, ledger);

  // 4. PRD sources + outcome records, plan records, mission records (scheduler).
  removeOwned(opsPath(cwd, 'scheduler', 'epics', epicId), 'scheduler', 'prd-sources', ledger);
  removeOwned(opsPath(cwd, 'plan-records', epicId), 'scheduler', 'plan-records', ledger);
  removeOwned(opsPath(cwd, 'scheduler', 'missions', epicId), 'scheduler', 'mission-record', ledger);
  // 4b. Published artifacts (artifacts), pinned entries too.
  for (const id of folderIds) removeOwned(opsPath(cwd, 'artifacts', id), 'artifacts', 'artifacts', ledger);

  // 5. Event log (event-log).
  for (const id of folderIds) removeOwned(opsPath(cwd, 'events', id), 'event-log', 'event-log', ledger);

  // 6. Agent snapshot, only when nothing else still pins it (agents).
  if (snapshotId && /^[0-9a-f]{64}$/.test(snapshotId)
    && !snapshotRefsElsewhere(cwd, epicId, sessions, jobs).has(snapshotId)) {
    const snapFile = opsPath(cwd, 'agents', 'snapshots', `${snapshotId}.json`);
    removeOwned(snapFile, 'agents', 'agent-snapshot', ledger);
  }

  // 7. Pasted images, then the texts that name them: conversation, archived
  //    transcript, Epic JSON(s), index row (epics).
  for (const file of pastedImages) removeOwned(file, 'epics', 'pasted-image', ledger);
  for (const file of conversationFiles) removeOwned(file, 'epics', 'conversation', ledger);
  const { sidecarPath } = require('./archivedTranscript.cjs');
  const sidecar = sidecarPath(cwd, epicId);
  removeOwned(sidecar, 'epics', 'archived-transcript', ledger);
  for (const { file } of ownArchives) removeOwned(file, 'epics', 'epic-json', ledger);
  await purgeIndexRow(cwd, epicId, ledger);

  const summary = summarize(ledger);
  if (isDryRun) return { ok: true, dryRun: true, ...summary, removed: [] };

  require('../telemetry/auditLog.cjs').appendAuditEvent('epic_purged', { epicId });
  return { ok: true, dryRun: false, ...summary, removed: summary.artifacts.map((a) => a.path) };
}

module.exports = { purgeEpic, PURGE_AUTHORITY_IPC, PURGE_ARTIFACT_KINDS };
