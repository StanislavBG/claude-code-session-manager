'use strict';

// Built-in Ambient Agent drivers: sm (one allow-listed agent op), session (focus /
// dictate / new session after confirm) and desktop (one FreeFall task). Every
// collaborator comes through deps; defaultDeps() lazily requires the real modules.

/** Spoken once per desktop run when the screen-share picker waits for the owner. */
const PORTAL_WAIT_SAY = 'Choose the screen to share in the dialog on your screen.';

const path = require('path');
const { z } = require('zod');

const STOPPED = Object.freeze({ ok: false, say: 'Stopped.' });
const STOP_BUDGET_MS = 900;
const DESKTOP_STATUS_BUDGET_MS = 1500;

/** Run fn, swallow any throw, never wait longer than STOP_BUDGET_MS. */
function safeStop(fn) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, STOP_BUDGET_MS);
    Promise.resolve().then(fn).catch(() => {}).then(() => { clearTimeout(t); resolve(undefined); });
  });
}

const aborted = (ctx) => !!(ctx && ctx.signal && ctx.signal.aborted);

const OP_ERROR_TEXT = {
  unknown_op: 'I do not know that operation.',
  not_allowed: 'That operation is not allowed by voice.',
  invalid_args: 'That operation got arguments it cannot use.',
  turn_unverified: 'I could not verify your spoken request.',
  turn_already_used: 'That spoken request was already used.',
};

function opErrorSay(error) {
  const known = OP_ERROR_TEXT[error];
  if (known) return known;
  const s = String(error || 'unknown error').replace(/[_-]+/g, ' ').slice(0, 120);
  return `The operation failed: ${s}.`;
}

function tagOptions() {
  return require('../promptSessionSchema.cjs').EpicTagSchema.options;
}

function defaultDeps(desktopDeps = {}) {
  return {
    runOpForAmbient: (...a) => require('../agentOps/agentOps.cjs').runOpForAmbient(...a),
    ledger: null,
    sendToRenderer: (channel, payload) => {
      const { BrowserWindow } = require('electron');
      for (const w of BrowserWindow.getAllWindows()) {
        // ambient:* is desktop-only (remote 'deny' in apiSurface.json) — sendToWindow, never sendIfAlive.
        try { require('../sendToRenderer.cjs').sendToWindow(w, channel, payload); } catch { /* window gone */ }
      }
    },
    enqueueExternalPrompt: (...a) => require('../../chatRunner.cjs').enqueueExternalPrompt(...a),
    startExternalNewSession: (p) => require('../../chatRunner.cjs').startExternalNewSession(p),
    createProjectFolder: (p) => require('../projectFolder.cjs').createProjectFolder(p),
    recordCreatedProject: (p) => require('../feedback-remote/createdProjects.cjs').getCreatedProjects().record(p),
    newProjectParentDir: async () => null,
    validateParentDir: (abs) => require('../../config.cjs').validatePath(abs),
    knownProjectCwds: async () => (await require('../../agentLibrary.cjs').openProjects()).map((p) => p.cwd),
    listAgentTypes: async () => {
      const r = await require('../../agentLibrary.cjs').listPersonas();
      const list = Array.isArray(r) ? r : (r && Array.isArray(r.personas) ? r.personas : []);
      return list.map((p) => (typeof p === 'string' ? p : p && p.name)).filter(Boolean);
    },
    runDesktopTask: (body, origin, opts) => {
      const routes = require('../desktop/desktopAdminRoutes.cjs');
      return routes.runDesktopTask(routes.depsOf(desktopDeps), () => body, origin, opts);
    },
    desktopReadiness: async () => {
      const routes = require('../desktop/desktopAdminRoutes.cjs');
      const d = routes.depsOf(desktopDeps);
      if (!d.readSettings().enabled) return { reason: 'desktop-control-off' };
      const ni = await require('../desktop/desktopContract.cjs').notInstalledCheck(d);
      if (ni) return { reason: ni.reason };
      let st = null;
      let t;
      try {
        st = await Promise.race([
          Promise.resolve().then(() => d.runtime().status()),
          new Promise((resolve) => { t = setTimeout(() => resolve(null), DESKTOP_STATUS_BUDGET_MS); }),
        ]);
      } catch { st = null; } finally { clearTimeout(t); }
      const out = { reason: null };
      if (st && Array.isArray(st.modes)) {
        out.modes = st.modes.filter((m) => typeof m === 'string');
        if (typeof st.driveRefusal === 'string' && st.driveRefusal) out.driveRefusal = st.driveRefusal;
      }
      // Mac only: the runtime lists missing permissions in the order the owner should fix them.
      const problems = st && st.readiness && st.readiness.problems;
      const first = Array.isArray(problems) ? problems[0] : null;
      if (first && typeof first.code === 'string') out.permissionProblem = first.code;
      return out;
    },
    desktopStop: () => require('../desktop/desktopAdminRoutes.cjs').getDesktopRuntime().stopTask(),
  };
}

function createSmDriver(deps) {
  return {
    id: 'sm',
    title: 'Session Manager',
    actions: () => [{
      name: 'op',
      summary: 'Run one allow-listed Session Manager agent op.',
      args: z.object({ op: z.string().min(1), args: z.any().optional(), cwd: z.string().optional(), epicId: z.string().optional(), kind: z.string().optional() }),
    }],
    status: async () => ({ ready: true }),
    run: async (action, ctx) => {
      if (aborted(ctx)) return STOPPED;
      if (!action || action.name !== 'op') return { ok: false, say: 'I do not know that action.' };
      const a = action.args || {};
      const turningOff = a.op === 'ambient.set_enabled' && a.args && a.args.enabled === false;
      let r;
      try {
        r = await deps.runOpForAmbient(a.op, a.args, { turnId: ctx.turnId, ledger: deps.ledger, cwd: a.cwd ?? null, epicId: a.epicId ?? null });
      } catch (e) {
        return { ok: false, say: opErrorSay(e && e.message) };
      }
      if (aborted(ctx)) return STOPPED;
      if (!r || r.ok !== true) return { ok: false, say: opErrorSay(r && r.error), detail: r };
      if (a.kind === 'get') return { ok: true, say: require('./resultSay.cjs').summarizeOpResult(a.op, r.result), detail: r.result };
      const own = r.result && typeof r.result === 'object' && typeof r.result.say === 'string' && r.result.say.trim() ? r.result.say : null;
      // turningOff: the op itself speaks the farewell (setEnabled farewell), so speak nothing here
      if (turningOff && !own) return { ok: true, silent: true, say: 'Ambient is off.', detail: r.result };
      return { ok: true, say: own || 'Done.', detail: r.result };
    },
    stop: () => safeStop(() => {}),
  };
}

const NewSessionSchema = z.object({
  cwd: z.string().min(1),
  agentType: z.string().min(1).optional(),
  tag: z.string().optional(),
  prompt: z.string().min(1).max(2000),
}).strict();

/**
 * Resolve a spoken/judged cwd against the known project cwds: exact match after
 * trimming a trailing slash, else the ONE known cwd whose folder name matches.
 * @returns {{ ok: true, cwd: string } | { ok: false, say: string }}
 */
function resolveProjectCwd(raw, known) {
  const list = Array.isArray(known) ? known.filter((c) => typeof c === 'string' && c) : [];
  const s = String(raw == null ? '' : raw).trim();
  const trimmed = s.length > 1 ? s.replace(/\/+$/, '') : s;
  const name = path.basename(trimmed) || trimmed || s;
  const refuse = { ok: false, say: `I don't know a project called ${name}.` };
  if (!trimmed) return refuse;
  const norm = (c) => (c.length > 1 ? c.replace(/\/+$/, '') : c);
  const exact = list.find((c) => norm(c) === trimmed);
  if (exact) return { ok: true, cwd: exact };
  const want = name.toLowerCase();
  const byName = list.filter((c) => path.basename(norm(c)).toLowerCase() === want);
  if (byName.length === 1) return { ok: true, cwd: byName[0] };
  return refuse;
}

function createSessionDriver(deps) {
  const bad = { ok: false, say: 'I could not understand that session request.' };
  async function newSession(args, ctx) {
    const p = NewSessionSchema.safeParse(args);
    if (!p.success) return bad;
    const v = { ...p.data };
    try {
      const r = resolveProjectCwd(v.cwd, await deps.knownProjectCwds());
      if (!r.ok) return { ok: false, say: r.say };
      v.cwd = r.cwd;
      if (v.agentType !== undefined) {
        const names = await deps.listAgentTypes();
        if (!Array.isArray(names) || !names.includes(v.agentType)) return { ok: false, say: `There is no agent called ${v.agentType}.` };
      }
      if (v.tag !== undefined && !tagOptions().includes(v.tag)) return { ok: false, say: `There is no tag called ${v.tag}.` };
    } catch {
      return { ok: false, say: 'I could not check the project list.' };
    }
    if (aborted(ctx)) return STOPPED;
    const folder = path.basename(v.cwd) || v.cwd;
    let yes = false;
    try { yes = (await ctx.confirm(`Start a new session in ${folder}: "${v.prompt.slice(0, 80)}"?`)) === true; } catch { yes = false; }
    if (!yes) return { ok: false, say: 'Cancelled.' };
    if (aborted(ctx)) return STOPPED;
    const payload = { cwd: v.cwd, prompt: v.prompt };
    if (v.agentType !== undefined) payload.agentType = v.agentType;
    if (v.tag !== undefined) payload.tag = v.tag;
    const r = await deps.startExternalNewSession(payload);
    if (r && r.ok === true) return { ok: true, say: `Started a session in ${folder}.`, detail: r };
    return { ok: false, say: 'The new session did not start.', detail: r };
  }

  async function newProject(args, ctx) {
    const v = require('../projectFolder.cjs').validateProjectName(args.name);
    if (!v.ok) return { ok: false, say: `I can't use that name: ${v.error}` };
    const name = v.name;
    let parentDir = typeof args.parentDir === 'string' && args.parentDir ? args.parentDir : null;
    if (!parentDir) { try { parentDir = await deps.newProjectParentDir(); } catch { parentDir = null; } }
    if (!parentDir) return { ok: false, say: "I don't know where to put new projects." };
    // Defense in depth: never trust the caller to have validated the parent (same rule as projectCreate.cjs).
    if (typeof parentDir !== 'string' || !path.isAbsolute(parentDir) || parentDir.includes('\0')) {
      return { ok: false, say: "I don't know where to put new projects." };
    }
    try {
      if (typeof deps.validateParentDir !== 'function') throw new Error('no validator');
      deps.validateParentDir(parentDir);
    } catch {
      return { ok: false, say: "I don't know where to put new projects." };
    }
    if (aborted(ctx)) return STOPPED;
    const c = await deps.createProjectFolder({ parentDir, name });
    if (!c || c.ok !== true) {
      if (c && c.code === 'exists') return { ok: false, say: `A folder named ${name} already exists, so I did not create it.`, detail: c };
      if (c && c.code === 'invalid-name') return { ok: false, say: `I can't use that name: ${c.error}`, detail: c };
      return { ok: false, say: `I could not create ${name}: ${(c && c.error) || 'unknown error'}`, detail: c };
    }
    const cwd = c.path;
    try { await deps.recordCreatedProject({ cwd, fromCwd: parentDir, externalRef: 'ambient:' + ctx.turnId, repo: null }); } catch { /* ledger only */ }
    const prompt = typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt : `New project ${name}.`;
    let r;
    try { r = await deps.startExternalNewSession({ cwd, prompt }); } catch { r = null; }
    if (r && r.ok === true) return { ok: true, say: `Created ${name} and started a session in it.`, detail: r };
    return { ok: false, say: `I created ${name} but the session did not start.`, detail: r };
  }

  return {
    id: 'session',
    title: 'Sessions',
    actions: () => [
      { name: 'focus', summary: 'Show an Epic in the main window.', args: z.object({ epicId: z.string().min(1) }) },
      { name: 'dictate', summary: 'Send a prompt into an Epic as the human.', args: z.object({ epicId: z.string().min(1), text: z.string().min(1) }) },
      { name: 'new_session', summary: 'Start a new session after confirmation.', args: NewSessionSchema },
      { name: 'new_project', summary: 'Create a project folder and start a session in it (confirmed by the caller).', args: z.object({ name: z.string().min(1), parentDir: z.string().optional(), prompt: z.string().optional() }) },
    ],
    status: async () => ({ ready: true }),
    run: async (action, ctx) => {
      if (aborted(ctx)) return STOPPED;
      const a = (action && action.args) || {};
      try {
        switch (action && action.name) {
          case 'focus':
            if (typeof a.epicId !== 'string' || !a.epicId) return { ok: false, say: 'I need a session to focus.' };
            deps.sendToRenderer('ambient:focus-epic', { epicId: a.epicId });
            return { ok: true, say: 'Focused.' };
          case 'dictate': {
            if (typeof a.epicId !== 'string' || !a.epicId || typeof a.text !== 'string' || !a.text) {
              return { ok: false, say: 'I need a session and some words to send.' };
            }
            const r = await deps.enqueueExternalPrompt(a.epicId, a.text, { relay: 'ambient' });
            const d = r && r.disposition;
            if (d === 'sent') return { ok: true, say: 'Sent.' };
            if (d === 'queued') return { ok: true, say: 'Queued behind the running turn.' };
            if (d === 'refused') return { ok: false, say: 'The session refused the prompt.', detail: r };
            if (d === 'unconfirmed') {
              const say = r.reason === 'no-window'
                ? 'The app window is not open, so I could not send it.'
                : 'The app did not confirm the prompt in time.';
              return { ok: false, say, detail: r };
            }
            return { ok: false, say: 'The prompt was not sent.', detail: r };
          }
          case 'new_session':
            return await newSession(a, ctx);
          case 'new_project':
            return await newProject(a, ctx);
          default:
            return { ok: false, say: 'I do not know that action.' };
        }
      } catch {
        return { ok: false, say: 'That did not work.' };
      }
    },
    stop: () => safeStop(() => {}),
  };
}

/** Last non-empty output line, ANSI-stripped, ≤300 chars; 'Done.' when nothing speakable. */
function lastLineSay(output) {
  if (typeof output !== 'string') return 'Done.';
  const { stripAnsi } = require('../app-preview/appPreviewScripts.cjs');
  const { lastLine } = require('../desktop/freefallRuntime.cjs');
  const last = lastLine(stripAnsi(output));
  if (!/[\p{L}\p{N}]/u.test(last)) return 'Done.';
  return last.length > 300 ? last.slice(0, 299) + '…' : last;
}

function createDesktopDriver(deps) {
  const contract = () => require('../desktop/desktopContract.cjs');
  return {
    id: 'desktop',
    title: 'Desktop',
    actions: () => [{ name: 'task', summary: 'Run one desktop task through FreeFall.', args: contract().RunTaskSchema }],
    status: async () => {
      let r;
      try { r = await deps.desktopReadiness(); } catch { r = { reason: 'status-failed' }; }
      if (r && r.reason) return { ready: false, reason: contract().refusalText(r.reason) };
      const out = { ready: true };
      // Still ready: only a request that reaches the runtime makes macOS ask for the permission.
      if (r && r.permissionProblem) out.permissionNote = contract().refusalText(r.permissionProblem);
      if (!r || !Array.isArray(r.modes)) return out;
      out.modes = r.modes;
      if (r.driveRefusal) {
        out.driveRefusal = r.driveRefusal;
        out.driveNote = contract().refusalText(r.driveRefusal);
      } else if (!r.modes.includes('drive')) {
        out.driveNote = contract().refusalText('drive-unsupported-headless');
      }
      return out;
    },
    run: async (action, ctx) => {
      if (aborted(ctx)) return STOPPED;
      if (!action || action.name !== 'task') return { ok: false, say: 'I do not know that action.' };
      const p = contract().RunTaskSchema.safeParse(action.args);
      if (!p.success) return { ok: false, say: 'That desktop task is not valid.' };
      let res;
      try {
        res = await deps.runDesktopTask(p.data, 'ambient:' + ctx.turnId, { supervised: true, onPortalWait: () => ctx.say(PORTAL_WAIT_SAY) });
      } catch {
        return { ok: false, say: 'Desktop control could not finish that.' };
      }
      const out = res && res.out;
      if (out && out.ok === true) return { ok: true, say: lastLineSay(out.output), detail: out };
      return { ok: false, say: contract().refusalText(out && out.reason, out && out.detail), detail: out };
    },
    stop: () => safeStop(() => deps.desktopStop()),
  };
}

/** deps.desktopDeps: a depsOf-compatible { readSettings, platform, isInstalled, ... } for the default desktop readiness/run. */
function createBuiltinDrivers(deps) {
  const d = { ...defaultDeps((deps && deps.desktopDeps) || {}), ...(deps || {}) };
  return [createSmDriver(d), createSessionDriver(d), createDesktopDriver(d)];
}

module.exports = { createBuiltinDrivers, defaultDeps, resolveProjectCwd };
