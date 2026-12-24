'use strict';

/**
 * macroLibrary.cjs — the global, machine-local Macro library.
 *
 * A Macro is a one-click sidebar "HOT KEYS" button that starts a new session
 * with a preset Agent + Tag + Initial Prompt (e.g. label "Build the Project",
 * agent `builder`, tag `build`, prompt "Build and publish this project").
 * Each macro lists which projects show it.
 *
 * Store: `~/.claude/session-manager/macros.json`, `{ version: 1, macros: Macro[] }`.
 * The path is fixed; every exported function accepts an optional
 * `{ filePath }` ONLY so tests can inject a temp file — IPC handlers never
 * forward renderer input as a path.
 *
 * Reads are tolerant: invalid entries are dropped individually (one
 * console.warn per read). A missing file triggers the one-time migration. An
 * UNPARSEABLE file is never treated as missing: it is renamed to
 * `macros.json.corrupt-<timestamp>` (kept for recovery), a warning is logged,
 * and a fresh empty store is written WITHOUT re-running migration.
 * Writes go through writeJsonAtomic and are serialized by an in-module
 * promise chain so concurrent saves never clobber each other.
 *
 * One-time migration: when macros.json does not exist, listMacros seeds it
 * from the retired Agent Library persona frontmatter (`action:`,
 * `actionLabel:`, `projects:`). On success the file is written (even with
 * `macros: []`) so migration never reruns; if listing personas throws, nothing
 * is written and the next call retries.
 *
 * `projects` entries are absolute project cwds or the literal '*' (every
 * project). setMacroProject cannot narrow a '*' macro: it returns
 * `{ ok: false, error: 'macro is shown in every project' }`.
 *
 * A surface 'project-home' macro is shown in every project (only its generated
 * artifacts are per project); this module enforces that on load (a narrowed
 * stored entry is widened to ['*']) and on save (projects forced to ['*']).
 *
 * A surface 'project-video' macro is one project's own Video tool (Project
 * Home ▸ Video): its `projects` is exactly one absolute cwd — never '*', never
 * widened, never given a second project — and it may carry a `job`
 * declaration `{ estimateMinutes, repoPaths?, review? }` stored as is. saveMacro
 * refuses `job` on every other surface and on built-ins; a read drops such a
 * stale key (a built-in's job is read live from BUILTIN_MACROS by withBuiltinJobs).
 *
 * A non-built-in 'project-home' or 'project-video' macro may carry `voiceId`, the
 * tool's default library voice (VOICE_ID_RE); a project-video job gets it as
 * SM_VOICE_ID unless the press picks another (macroJobDispatch.cjs). saveMacro
 * refuses it on a 'sessions' macro (VOICE_SURFACE_ONLY) and on a built-in
 * (VOICE_NOT_ON_BUILTIN); a read drops such a stale key.
 *
 * A non-built-in 'project-video' macro run by `sm` may carry `mission`, the id of
 * the mission its background job runs on (macroJobDispatch.cjs writes it as the
 * PRD's agentType). saveMacro refuses it anywhere else, a save that moves the
 * macro to another agent removes it, and a read drops a stale key. A built-in's
 * mission is read live from BUILTIN_MACROS by withBuiltinJobs, never stored.
 *
 * Plain Node, no Electron imports.
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { z } = require('zod');
const { writeJsonAtomic } = require('../util/atomicFs.cjs');
const { EpicTagSchema } = require('../promptSessionSchema.cjs');
const { WORK_TYPES } = require('../prd/workTypeLibrary.cjs');
const { PERSONA_NAME_RE } = require('./personaResolve.cjs');
const { MISSION_ID_RE } = require('./missionLibrary.cjs');
const { schedulerHome } = require('../scheduler/schedulerPaths.cjs');
const { BUILTIN_MACROS } = require('./builtinMacros.cjs');

const ALL_PROJECTS = '*';
const STORE_VERSION = 1;

const MacroIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'invalid macro id');
const MacroLabelSchema = z.string().trim().min(1).max(60);
const MacroAgentNameSchema = z.string().regex(PERSONA_NAME_RE, 'agent name must be lowercase, hyphenated (e.g. "my-agent")');
const MacroPromptSchema = z.string().trim().min(1).max(8000);
const AbsolutePathSchema = z.string().max(1024).refine(
  (v) => !v.includes('\0') && path.isAbsolute(v),
  'must be an absolute path',
);
const MacroProjectEntrySchema = z.union([z.literal(ALL_PROJECTS), AbsolutePathSchema]);
const MacroProjectsSchema = z.array(MacroProjectEntrySchema).max(200);
const MacroSurfaceSchema = z.enum(['sessions', 'project-home', 'project-video']);

const PROJECT_VIDEO_ONE_PROJECT = 'a Project Video tool belongs to exactly one project';
const JOB_SURFACE_ONLY = 'job is allowed only on a Project Video tool';
const JOB_NOT_ON_BUILTIN = 'a built-in macro job cannot be set';
const VOICE_SURFACE_ONLY = 'voiceId is allowed only on a Project Home or Project Video tool';
const VOICE_NOT_ON_BUILTIN = 'a built-in macro voiceId cannot be set';
const { VOICE_ID_RE } = require('../demo-video-kit/voiceLibrary.cjs');
const MacroVoiceIdSchema = z.string().regex(VOICE_ID_RE, 'invalid voiceId');
const VOICE_SURFACES = new Set(['project-home', 'project-video']);

const MISSION_AGENT = 'sm';
const MISSION_SURFACE_ONLY = 'mission is allowed only on a Project Video tool';
const MISSION_NOT_ON_BUILTIN = 'a built-in macro mission cannot be set';
const MISSION_AGENT_ONLY = `mission is allowed only when the agent is ${MISSION_AGENT}`;
const MacroMissionSchema = z.string().regex(MISSION_ID_RE, 'invalid mission');

/** Agents the app used to ship; each one's work is now a mission run by sm. */
const FORMER_SHIPPED_AGENTS = Object.freeze([
  'blender-artist',
  'competitive-analyst',
  'competitive-researcher',
  'demo-video-builder',
  'dev-lead',
  'forma-artist',
  'md-network-curator',
  'plan-reviewer',
  'project-home-builder',
  'validator',
]);

/** Why this macro cannot carry a mission, or null when it can. */
function missionRefusal(macro) {
  if (macro.builtin) return MISSION_NOT_ON_BUILTIN;
  if (macro.surface !== 'project-video') return MISSION_SURFACE_ONLY;
  if (macro.agentName !== MISSION_AGENT) return MISSION_AGENT_ONLY;
  return null;
}

/** Repo-relative path a Project Video job may write: '/'-separated, inside the repo, outside ops/git state. */
const JobRepoPathSchema = z.string().min(1).max(200).superRefine((v, ctx) => {
  const bad = (message) => ctx.addIssue({ code: 'custom', message });
  if (v.includes('\\')) bad('repoPath must use "/", not a backslash');
  if (v.includes('\0')) bad('repoPath must not contain a NUL byte');
  if (v.startsWith('/')) bad('repoPath must be relative (no leading "/")');
  if (v.split('/').some((seg) => seg === '..' || seg === '.')) bad('repoPath must not contain a "." or ".." segment');
  if (v.startsWith('session-manager-operations/')) bad('repoPath must not be under session-manager-operations/');
  if (v.startsWith('.git')) bad('repoPath must not start with .git');
});
const MacroJobSchema = z.object({
  estimateMinutes: z.number().int().min(5).max(60),
  repoPaths: z.array(JobRepoPathSchema).min(1).max(20).optional(),
  review: z.boolean().optional(),
}).strict();

/** True iff `projects` is exactly one absolute cwd (not '*'). */
function isSingleProject(projects) {
  return Array.isArray(projects) && projects.length === 1 && projects[0] !== ALL_PROJECTS;
}

const MACRO_INPUT_MAX_LEN = 500;
const MACRO_PLACEHOLDER_RE = /\{\{\s*([a-z][a-z0-9_]{0,31})\s*\}\}/g;

const MacroInputSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, 'invalid input name'),
  label: z.string().trim().min(1).max(60),
  default: z.string().max(MACRO_INPUT_MAX_LEN).optional(),
  required: z.boolean().optional(),
  options: z.array(z.string().min(1).max(MACRO_INPUT_MAX_LEN)).min(1).max(20).optional(),
});
const MacroInputsSchema = z.array(MacroInputSchema).max(10);

/** Cross-field checks; a no-op when `inputs` is absent/empty so legacy literal `{{x}}` prompts still load. */
function refineInputs(value, ctx) {
  if (!value.inputs || value.inputs.length === 0) return;
  const seen = new Set();
  value.inputs.forEach((input, i) => {
    if (seen.has(input.name)) {
      ctx.addIssue({ code: 'custom', path: ['inputs', i, 'name'], message: `duplicate input name: ${input.name}` });
    }
    seen.add(input.name);
    if (input.default !== undefined && input.options && !input.options.includes(input.default)) {
      ctx.addIssue({ code: 'custom', path: ['inputs', i, 'default'], message: `default for "${input.name}" is not one of its options` });
    }
  });
  const re = new RegExp(MACRO_PLACEHOLDER_RE.source, 'g');
  for (const m of value.prompt.matchAll(re)) {
    if (!seen.has(m[1])) {
      ctx.addIssue({ code: 'custom', path: ['prompt'], message: `prompt placeholder {{${m[1]}}} is not declared in inputs` });
    }
  }
}

/** Distinct `{{name}}` placeholder names in first-seen order. */
function macroPlaceholders(prompt) {
  const names = [];
  for (const m of String(prompt).matchAll(new RegExp(MACRO_PLACEHOLDER_RE.source, 'g'))) {
    if (!names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

/** `{ [name]: default ?? '' }` for every declared input. */
function defaultMacroValues(inputs) {
  const out = {};
  for (const i of inputs || []) out[i.name] = i.default ?? '';
  return out;
}

function sanitizeMacroValue(v) {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

const MACRO_PROMPT_RENDERED_MAX_LEN = 8000;

/**
 * Mirrors `src/renderer/lib/macroPrompt.ts` renderMacroPrompt, but strict for macros
 * without inputs: a placeholder with no declared input is always an error.
 * @returns {{ ok: true, prompt: string } | { ok: false, error: string }}
 */
function renderMacroPrompt(prompt, inputs, values) {
  const vals = values && typeof values === 'object' ? values : {};
  const clean = Object.create(null);
  for (const input of inputs || []) {
    const own = Object.prototype.hasOwnProperty.call(vals, input.name) && typeof vals[input.name] === 'string';
    const v = sanitizeMacroValue(own ? vals[input.name] : (input.default ?? ''));
    if (v === '') {
      if (input.required) return { ok: false, error: `"${input.label}" is required` };
    } else if (v.length > MACRO_INPUT_MAX_LEN) {
      return { ok: false, error: `"${input.label}" is longer than ${MACRO_INPUT_MAX_LEN} characters` };
    } else if (input.options && input.options.length > 0 && !input.options.includes(v)) {
      return { ok: false, error: `"${input.label}" must be one of: ${input.options.join(', ')}` };
    }
    clean[input.name] = v;
  }

  for (const name of macroPlaceholders(prompt)) {
    if (!(name in clean)) return { ok: false, error: `prompt uses undeclared input {{${name}}}` };
  }

  const rendered = String(prompt).replace(new RegExp(MACRO_PLACEHOLDER_RE.source, 'g'), (_m, n) => clean[n]);
  if (rendered.length > MACRO_PROMPT_RENDERED_MAX_LEN) {
    return { ok: false, error: `rendered prompt is longer than ${MACRO_PROMPT_RENDERED_MAX_LEN} characters` };
  }
  return { ok: true, prompt: rendered };
}

/**
 * A job outside a custom Project Video tool is stale (e.g. a stored or live
 * built-in job of a different shape): drop the key, keep the macro. Same for a
 * voiceId or mission the macro cannot carry. saveMacro refuses these outright;
 * reads stay tolerant.
 */
function stripForeignJob(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  let out = entry;
  if ('job' in out && !(out.surface === 'project-video' && !out.builtin)) {
    const { job: _stale, ...rest } = out;
    out = rest;
  }
  if ('voiceId' in out && !(VOICE_SURFACES.has(out.surface) && !out.builtin)) {
    const { voiceId: _staleVoice, ...rest } = out;
    out = rest;
  }
  if ('mission' in out && missionRefusal(out)) {
    const { mission: _staleMission, ...rest } = out;
    out = rest;
  }
  return out;
}

const MacroObjectSchema = z.object({
  id: MacroIdSchema,
  label: MacroLabelSchema,
  agentName: MacroAgentNameSchema,
  tag: EpicTagSchema,
  prompt: MacroPromptSchema,
  projects: MacroProjectsSchema,
  surface: MacroSurfaceSchema.default('sessions'),
  builtin: z.boolean().optional(),
  builtinVersion: z.number().int().optional(),
  createdAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
  inputs: MacroInputsSchema.optional(),
  // Projects this macro's session may start work in without approval. Set only by the app's IPC save.
  autoStartTargets: MacroProjectsSchema.optional(),
  // Human consent that a local script may start this macro (POST /admin/macros/run). Set only by the app's IPC save.
  scriptStart: z.boolean().optional(),
  // Background job declaration; only on a non-built-in 'project-video' macro.
  job: MacroJobSchema.optional(),
  // Default library voice; only on a non-built-in 'project-home' / 'project-video' macro.
  voiceId: MacroVoiceIdSchema.optional(),
  // Mission the background job runs on; only on a non-built-in 'project-video' macro run by sm.
  mission: MacroMissionSchema.optional(),
}).superRefine((value, ctx) => {
  refineInputs(value, ctx);
  if (value.surface === 'project-video' && !isSingleProject(value.projects)) {
    ctx.addIssue({ code: 'custom', path: ['projects'], message: PROJECT_VIDEO_ONE_PROJECT });
  }
  if (value.voiceId !== undefined) {
    if (value.builtin) ctx.addIssue({ code: 'custom', path: ['voiceId'], message: VOICE_NOT_ON_BUILTIN });
    else if (!VOICE_SURFACES.has(value.surface)) ctx.addIssue({ code: 'custom', path: ['voiceId'], message: VOICE_SURFACE_ONLY });
  }
  if (value.mission !== undefined) {
    const refusal = missionRefusal(value);
    if (refusal) ctx.addIssue({ code: 'custom', path: ['mission'], message: refusal });
  }
});
const MacroSchema = z.preprocess(stripForeignJob, MacroObjectSchema);

const MacroSaveSchema = z.object({
  id: MacroIdSchema.optional(),
  label: MacroLabelSchema,
  agentName: MacroAgentNameSchema,
  tag: EpicTagSchema,
  prompt: MacroPromptSchema,
  // Omitted (not merely `[]`) means "leave projects unchanged" on update, so a
  // label/prompt-only edit of a macro (builtin or otherwise) can't silently
  // wipe its visibility back to no projects. `undefined` on create means [].
  projects: MacroProjectsSchema.optional(),
  surface: MacroSurfaceSchema.optional(),
  // Omitted keeps the stored list on update; `[]` clears it.
  inputs: MacroInputsSchema.optional(),
  // Omitted keeps the stored list on update; `[]` clears it.
  autoStartTargets: MacroProjectsSchema.optional(),
  // Human consent that a local script may start this macro (POST /admin/macros/run). Set only by the app's IPC save.
  scriptStart: z.boolean().optional(),
  // Omitted keeps the stored job on update; `null` removes it. Only on a 'project-video' macro.
  job: MacroJobSchema.nullable().optional(),
  // Omitted keeps the stored voiceId on update; `null` removes it. Only on a 'project-home' / 'project-video' macro.
  voiceId: MacroVoiceIdSchema.nullable().optional(),
  // Omitted keeps the stored mission on update; `null` removes it. Only on a 'project-video' macro run by sm.
  mission: MacroMissionSchema.nullable().optional(),
}).superRefine(refineInputs);

const MacroDeleteSchema = z.object({ id: MacroIdSchema });

const MacroSetProjectSchema = z.object({
  id: MacroIdSchema,
  cwd: AbsolutePathSchema,
  enabled: z.boolean(),
});

const MacroRemoveFromProjectSchema = z.object({ id: MacroIdSchema, cwd: AbsolutePathSchema });

function defaultFilePath() {
  return path.join(schedulerHome(), 'macros.json');
}

function resolvePath(opts) {
  return (opts && opts.filePath) || defaultFilePath();
}

/**
 * Canonical cwd form. MUST match the renderer's `normalizeCwd`
 * (src/renderer/lib/knownProjectAggregate.ts): trim, collapse repeated `/`,
 * strip trailing `/` (root stays `/`). '*' passes through.
 */
function normalizeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd === ALL_PROJECTS) return cwd;
  const collapsed = cwd.trim().replace(/\/{2,}/g, '/');
  if (collapsed === '/') return '/';
  return collapsed.replace(/\/+$/, '');
}

/** True iff the macro is shown for `cwd`: its projects include '*' or the normalized cwd. */
function macroVisibleIn(macro, cwd) {
  const projects = (macro && macro.projects) || [];
  return projects.includes(ALL_PROJECTS) || projects.includes(normalizeCwd(cwd));
}

/** True iff the macro may auto-start work in `toCwd`: autoStartTargets includes '*' or the normalized cwd. */
function macroAllowsAutoStart(macro, toCwd) {
  const targets = (macro && macro.autoStartTargets) || [];
  return targets.includes(ALL_PROJECTS) || targets.includes(normalizeCwd(toCwd));
}

function normalizeProjects(projects) {
  const out = [];
  for (const p of projects || []) {
    const n = normalizeCwd(p);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

function slugify(label) {
  const s = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '');
  return s || 'macro';
}

function newId(label, taken) {
  for (let i = 0; i < 20; i++) {
    const id = `${slugify(label)}-${crypto.randomBytes(3).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
  return `${slugify(label)}-${crypto.randomUUID()}`.slice(0, 64);
}

// --- serialized writes ------------------------------------------------------

let writeChain = Promise.resolve();
function serialize(fn) {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(() => undefined, () => undefined);
  return run;
}

// --- read -------------------------------------------------------------------

/**
 * Pure read. Returns `{ state: 'missing' | 'corrupt' | 'unreadable' | 'ok', macros }`.
 * 'corrupt' = file exists but is not a JSON object; 'unreadable' = any other fs error.
 */
async function readStore(filePath) {
  let text;
  try {
    text = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'missing', macros: [] };
    console.warn(`[macroLibrary] cannot read ${filePath}:`, err && err.message);
    return { state: 'unreadable', macros: [] };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'corrupt', macros: [] };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'corrupt', macros: [] };
  const list = Array.isArray(raw.macros) ? raw.macros : [];
  const macros = [];
  let dropped = 0;
  const seen = new Set();
  for (const entry of list) {
    const normalized = entry && typeof entry === 'object' && Array.isArray(entry.projects)
      ? { ...entry, projects: normalizeProjects(entry.projects) }
      : entry;
    const r = MacroSchema.safeParse(normalized);
    if (r.success && !seen.has(r.data.id)) {
      seen.add(r.data.id);
      macros.push(r.data);
    } else {
      dropped++;
    }
  }
  if (dropped > 0 || !Array.isArray(raw.macros)) {
    console.warn(`[macroLibrary] dropped ${dropped} invalid macro entr${dropped === 1 ? 'y' : 'ies'} from ${filePath}`);
  }
  return { state: 'ok', macros };
}

async function writeStore(filePath, macros) {
  await writeJsonAtomic(filePath, { version: STORE_VERSION, macros });
}

function resolveBuiltins(opts) {
  return opts && Object.prototype.hasOwnProperty.call(opts, 'builtins') ? opts.builtins : BUILTIN_MACROS;
}

/**
 * Pure. Seeds any `builtins` entry missing from `macros` (as `builtin: true`),
 * and upgrades a stored built-in that is behind the shipped `builtinVersion`
 * AND unedited: `updatedAt === createdAt`, OR `isShippedCopy` (label/agent/tag
 * match and the prompt is one of the built-in's `priorPrompts`). A really
 * edited built-in is left untouched. Changing a built-in prompt means moving
 * the old prompt into `priorPrompts` in builtinMacros.cjs. Returns
 * `{ macros, changed }`.
 */
/**
 * True when `stored` matches an earlier shipped version of `builtin`. The
 * editor stamps `updatedAt` on every Save (even an unchanged one), so
 * timestamps alone cannot prove a real edit.
 */
function isShippedCopy(stored, builtin) {
  return (
    stored.label === builtin.label &&
    stored.agentName === builtin.agentName &&
    stored.tag === builtin.tag &&
    (builtin.priorPrompts || []).includes(stored.prompt)
  );
}

function copyInputs(inputs) {
  return inputs.map((i) => ({ ...i, ...(i.options ? { options: i.options.slice() } : {}) }));
}

function ensureBuiltins(macros, builtins) {
  /** @type {string[]} */
  const retired = [];
  if (!builtins || builtins.length === 0) return { macros, changed: false, retired };
  let changed = false;
  let next = macros.slice();
  const now = new Date().toISOString();
  for (const b of builtins) {
    const idx = next.findIndex((m) => m.id === b.id);
    if (idx === -1) {
      const seeded = {
        id: b.id,
        label: b.label,
        agentName: b.agentName,
        tag: b.tag,
        prompt: b.prompt,
        projects: b.projects.slice(),
        surface: b.surface,
        builtin: true,
        builtinVersion: b.builtinVersion,
        createdAt: now,
        updatedAt: now,
      };
      if (b.inputs) seeded.inputs = copyInputs(b.inputs);
      next.push(seeded);
      changed = true;
      if (Array.isArray(b.supersedes) && b.supersedes.length > 0) {
        const gone = new Set(b.supersedes);
        next = next.filter((m) => {
          if (gone.has(m.id) && m.builtin !== true) {
            retired.push(m.id);
            return false;
          }
          return true;
        });
      }
      continue;
    }
    const stored = next[idx];
    const storedVersion = stored.builtinVersion || 0;
    const neverEdited = stored.updatedAt === stored.createdAt || isShippedCopy(stored, b);
    if (storedVersion < b.builtinVersion && neverEdited) {
      next[idx] = {
        ...stored,
        label: b.label,
        agentName: b.agentName,
        tag: b.tag,
        prompt: b.prompt,
        surface: b.surface,
        builtinVersion: b.builtinVersion,
        updatedAt: stored.createdAt,
      };
      if (b.inputs) next[idx].inputs = copyInputs(b.inputs);
      else delete next[idx].inputs;
      changed = true;
    }
  }
  return { macros: next, changed, retired };
}

/**
 * Pure. A 'project-home' macro is shown in every project, so any such entry
 * whose `projects` is not exactly ['*'] comes back with ['*']. Every other
 * field — notably `updatedAt` — is left as is: ensureBuiltins reads
 * `updatedAt !== createdAt` as a human edit and would freeze a built-in.
 * Returns `{ macros, changed }`.
 */
function widenProjectHomeScope(macros) {
  let changed = false;
  const next = macros.map((m) => {
    if (m.surface !== 'project-home') return m;
    if (m.projects.length === 1 && m.projects[0] === ALL_PROJECTS) return m;
    changed = true;
    return { ...m, projects: [ALL_PROJECTS] };
  });
  return { macros: changed ? next : macros, changed };
}

/**
 * Pure. 'architect' and the FORMER_SHIPPED_AGENTS were retired in favor of 'sm':
 * any stored macro naming one comes back with 'sm' (updatedAt untouched, same
 * reason as widenProjectHomeScope). A 'project-video' macro with no mission also
 * keeps a former shipped agent's name as its mission, so its job still runs on
 * those instructions ('architect' was sm itself, so it has no mission). The rewrite is unconditional — it never
 * checks that sm.md is installed; a missing persona is installed at press time
 * by epicMint's first-use ensureBundledPersona (sm is bundled).
 * Returns `{ macros, changed }`.
 */
function rewriteRetiredAgentNames(macros) {
  let changed = false;
  const next = macros.map((m) => {
    const former = FORMER_SHIPPED_AGENTS.includes(m.agentName);
    if (!former && m.agentName !== 'architect') return m;
    changed = true;
    const next = { ...m, agentName: MISSION_AGENT };
    if (former && !m.mission && !missionRefusal(next)) next.mission = m.agentName;
    return next;
  });
  return { macros: changed ? next : macros, changed };
}

/** Apply project-home widening + builtin seeding/upgrades, writing only when something changed. */
async function applyBuiltins(filePath, macros, opts) {
  const builtins = resolveBuiltins(opts);
  const renamed = rewriteRetiredAgentNames(macros);
  const widened = widenProjectHomeScope(renamed.macros);
  const { macros: next, changed: builtinsChanged, retired } = ensureBuiltins(widened.macros, builtins);
  if (!builtinsChanged && !widened.changed && !renamed.changed) return { macros, failed: false };
  try {
    await writeStore(filePath, next);
  } catch (err) {
    console.warn('[macroLibrary] could not persist built-in macro seeding / project-home widening:', err && err.message);
    return { macros: widened.macros, failed: false };
  }
  for (const id of retired) {
    const by = (builtins || []).find((b) => Array.isArray(b.supersedes) && b.supersedes.includes(id));
    console.info(`[macroLibrary] retired macro ${id}, superseded by built-in ${by ? by.id : 'unknown'}`);
  }
  return { macros: next, failed: false };
}

// --- migration --------------------------------------------------------------

function isValidProject(p) {
  return p === ALL_PROJECTS || AbsolutePathSchema.safeParse(p).success;
}

function personasToMacros(personas, now) {
  const macros = [];
  const taken = new Set();
  for (const p of personas || []) {
    if (!p || typeof p.name !== 'string') continue;
    const declared = Array.isArray(p.projects) ? p.projects.filter((x) => typeof x === 'string' && x.trim()) : [];
    const normalized = normalizeProjects(declared);
    const projects = normalized.filter(isValidProject);
    const skipped = normalized.filter((x) => !isValidProject(x));
    if (skipped.length > 0) {
      console.warn(`[macroLibrary] persona "${p.name}": skipped non-absolute project entries: ${skipped.join(', ')}`);
    }
    const prompt = (p.action && String(p.action).trim()) || (p.description && String(p.description).trim()) || '';
    if (projects.length === 0 || !prompt) continue;
    // First persona tag in canonical TAG_LIBRARY order (WORK_TYPES mirrors it), else 'discussion'.
    const personaTags = Array.isArray(p.tags) ? p.tags : [];
    const tag = WORK_TYPES.find((t) => personaTags.includes(t)) || 'discussion';
    const label = String(p.actionLabel || p.name).trim().slice(0, 60);
    const candidate = {
      id: newId(label, taken),
      label,
      agentName: p.name,
      tag,
      prompt: prompt.slice(0, 8000),
      projects,
      createdAt: now,
      updatedAt: now,
    };
    const r = MacroSchema.safeParse(candidate);
    if (!r.success) continue;
    taken.add(r.data.id);
    macros.push(r.data);
  }
  return macros;
}

/** Returns the migrated macros, or `null` on failure (caller must NOT write). */
async function migrateFromPersonas(opts) {
  try {
    const listPersonas = (opts && opts.listPersonas) || require('../../agentLibrary.cjs').listPersonas;
    const personas = await listPersonas();
    return personasToMacros(personas, new Date().toISOString());
  } catch (err) {
    console.warn('[macroLibrary] persona migration failed; will retry on next call:', err && err.message);
    return null;
  }
}

/**
 * Load the store, repairing it as needed. MUST run inside `serialize`.
 * Returns `{ macros, failed }`; `failed` means nothing was persisted and the
 * caller must not write (migration failed / file unreadable / quarantine failed).
 */
async function loadStore(filePath, opts) {
  const cur = await readStore(filePath);
  if (cur.state === 'ok') return applyBuiltins(filePath, cur.macros, opts);
  if (cur.state === 'unreadable') return { macros: [], failed: true };
  if (cur.state === 'corrupt') {
    const quarantine = `${filePath}.corrupt-${Date.now()}`;
    try {
      await fsp.rename(filePath, quarantine);
    } catch (err) {
      console.warn(`[macroLibrary] ${filePath} is unparseable and could not be preserved:`, err && err.message);
      return { macros: [], failed: true };
    }
    console.warn(`[macroLibrary] ${filePath} is unparseable; preserved as ${quarantine}, starting with an empty library`);
    try {
      await writeStore(filePath, []);
    } catch (err) {
      console.warn('[macroLibrary] could not write fresh macros.json:', err && err.message);
      return { macros: [], failed: true };
    }
    return applyBuiltins(filePath, [], opts);
  }
  // missing: migrate once
  const seeded = await migrateFromPersonas(opts);
  if (seeded === null) return { macros: [], failed: true };
  try {
    await writeStore(filePath, seeded);
  } catch (err) {
    console.warn('[macroLibrary] could not write migrated macros.json:', err && err.message);
    return { macros: seeded, failed: true };
  }
  return applyBuiltins(filePath, seeded, opts);
}

// --- public API -------------------------------------------------------------

/**
 * Decorate built-in entries with their live `job` and `mission` from BUILTIN_MACROS
 * (`mission` only while the stored agentName is sm). Never persisted: both are read
 * at list time so a stored copy cannot freeze them.
 * A non-built-in macro's stored job (a Project Video tool's) is returned unchanged.
 */
function withBuiltinJobs(macros) {
  return macros.map((m) => {
    const b = BUILTIN_MACROS.find((x) => x.id === m.id);
    if (!b) return m;
    const { job: _stale, mission: _staleMission, ...rest } = m;
    if (b.job) rest.job = b.job;
    if (b.mission && m.agentName === MISSION_AGENT) rest.mission = b.mission;
    return rest;
  });
}

/** Pure. True only for a 'project-video' macro whose projects is exactly [cwd] and that declares a job. */
function isProjectVideoTool(macro, cwd) {
  if (!macro || macro.surface !== 'project-video') return false;
  if (!macro.job || typeof macro.job !== 'object') return false;
  const projects = macro.projects;
  return isSingleProject(projects) && typeof cwd === 'string' && projects[0] === normalizeCwd(cwd);
}

/** Throws unless the merged save's surface/projects/job/voiceId/mission combination is allowed. */
function assertSurfaceRules(saved, parsedJob, parsedVoiceId, parsedMission) {
  if (saved.surface === 'project-video' && !isSingleProject(saved.projects)) {
    throw new Error(PROJECT_VIDEO_ONE_PROJECT);
  }
  if (parsedJob !== undefined && parsedJob !== null) {
    if (saved.builtin) throw new Error(JOB_NOT_ON_BUILTIN);
    if (saved.surface !== 'project-video') throw new Error(JOB_SURFACE_ONLY);
  }
  if (parsedVoiceId !== undefined && parsedVoiceId !== null) {
    if (saved.builtin) throw new Error(VOICE_NOT_ON_BUILTIN);
    if (!VOICE_SURFACES.has(saved.surface)) throw new Error(VOICE_SURFACE_ONLY);
  }
  if (parsedMission !== undefined && parsedMission !== null) {
    const refusal = missionRefusal(saved);
    if (refusal) throw new Error(refusal);
  }
}

/** Apply the save's `voiceId` (omitted = keep, null = remove) and drop any voiceId the surface cannot carry. */
function applyVoiceId(saved, parsedVoiceId) {
  if (parsedVoiceId === null) delete saved.voiceId;
  else if (parsedVoiceId !== undefined) saved.voiceId = parsedVoiceId;
  if (!VOICE_SURFACES.has(saved.surface) || saved.builtin) delete saved.voiceId;
}

/** Apply the save's `mission` (omitted = keep, null = remove) and drop any mission the macro cannot carry. */
function applyMission(saved, parsedMission) {
  if (parsedMission === null) delete saved.mission;
  else if (parsedMission !== undefined) saved.mission = parsedMission;
  if (missionRefusal(saved)) delete saved.mission;
}

/** Apply the save's `job` (omitted = keep, null = remove) and drop any job the surface cannot carry. */
function applyJob(saved, parsedJob) {
  if (parsedJob === null) delete saved.job;
  else if (parsedJob !== undefined) saved.job = parsedJob;
  if (saved.surface !== 'project-video' || saved.builtin) delete saved.job;
}

/** @returns {Promise<Macro[]>} */
async function listMacros(opts = {}) {
  return withBuiltinJobs(await listMacrosRaw(opts));
}

async function listMacrosRaw(opts) {
  const filePath = resolvePath(opts);
  const first = await readStore(filePath);
  if (first.state === 'ok') {
    const { changed } = ensureBuiltins(first.macros, resolveBuiltins(opts));
    if (!changed && !widenProjectHomeScope(first.macros).changed
      && !rewriteRetiredAgentNames(first.macros).changed) return first.macros;
  }
  // Missing/corrupt/needs-seeding: repair inside the write chain so racing callers don't double-seed.
  return serialize(async () => (await loadStore(filePath, opts)).macros);
}

/** Load for a write; refuse to write over a store that could not be loaded. */
async function loadForWrite(filePath, opts) {
  const { macros, failed } = await loadStore(filePath, opts);
  if (failed) throw new Error('macro library unavailable (migration or read failed); try again');
  return macros;
}

/**
 * Create (no id) or update (id) a macro. Returns the saved Macro.
 * Throws on invalid input or unknown id.
 */
/** Merged-macro check: every `{{name}}` in the prompt must be a declared input. */
function assertPlaceholdersDeclared(macro) {
  const declared = new Set((macro.inputs || []).map((i) => i.name));
  for (const name of macroPlaceholders(macro.prompt)) {
    if (!declared.has(name)) throw new Error(`prompt placeholder {{${name}}} is not declared in inputs`);
  }
}

async function saveMacro(input, opts = {}) {
  const parsed = MacroSaveSchema.parse(input);
  const filePath = resolvePath(opts);
  return serialize(async () => {
    const macros = await loadForWrite(filePath, opts);
    const now = new Date().toISOString();
    let saved;
    if (parsed.id) {
      const idx = macros.findIndex((m) => m.id === parsed.id);
      if (idx === -1) throw new Error(`macro not found: ${parsed.id}`);
      if (macros[idx].builtin && parsed.surface !== undefined && parsed.surface !== macros[idx].surface) {
        throw new Error('built-in macro surface cannot be changed');
      }
      const surface = parsed.surface ?? macros[idx].surface;
      const projects = surface === 'project-home'
        ? [ALL_PROJECTS]
        : parsed.projects !== undefined ? normalizeProjects(parsed.projects) : macros[idx].projects;
      saved = {
        ...macros[idx],
        label: parsed.label,
        agentName: parsed.agentName,
        tag: parsed.tag,
        prompt: parsed.prompt,
        projects,
        surface,
        updatedAt: now,
      };
      if (parsed.inputs === undefined) {
        // keep whatever the spread carried over
      } else if (parsed.inputs.length === 0) {
        delete saved.inputs;
      } else {
        saved.inputs = parsed.inputs;
      }
      if (parsed.autoStartTargets === undefined) {
        // keep whatever the spread carried over
      } else if (parsed.autoStartTargets.length === 0) {
        delete saved.autoStartTargets;
      } else {
        saved.autoStartTargets = normalizeProjects(parsed.autoStartTargets);
      }
      if (parsed.scriptStart === true) saved.scriptStart = true;
      else if (parsed.scriptStart === false) delete saved.scriptStart;
      assertSurfaceRules(saved, parsed.job, parsed.voiceId, parsed.mission);
      applyJob(saved, parsed.job);
      applyVoiceId(saved, parsed.voiceId);
      applyMission(saved, parsed.mission);
      assertPlaceholdersDeclared(saved);
      macros[idx] = saved;
    } else {
      const surface = parsed.surface ?? 'sessions';
      const projects = surface === 'project-home'
        ? [ALL_PROJECTS]
        : parsed.projects !== undefined ? normalizeProjects(parsed.projects) : [];
      saved = {
        id: newId(parsed.label, new Set(macros.map((m) => m.id))),
        label: parsed.label,
        agentName: parsed.agentName,
        tag: parsed.tag,
        prompt: parsed.prompt,
        projects,
        surface,
        createdAt: now,
        updatedAt: now,
      };
      if (parsed.inputs && parsed.inputs.length > 0) saved.inputs = parsed.inputs;
      if (parsed.autoStartTargets && parsed.autoStartTargets.length > 0) {
        saved.autoStartTargets = normalizeProjects(parsed.autoStartTargets);
      }
      if (parsed.scriptStart === true) saved.scriptStart = true;
      assertSurfaceRules(saved, parsed.job, parsed.voiceId, parsed.mission);
      applyJob(saved, parsed.job);
      applyVoiceId(saved, parsed.voiceId);
      applyMission(saved, parsed.mission);
      assertPlaceholdersDeclared(saved);
      macros.push(saved);
    }
    await writeStore(filePath, macros);
    return saved;
  });
}

/** Idempotent: deleting an unknown id is still `{ ok: true }`. */
async function deleteMacro(input, opts = {}) {
  const { id } = MacroDeleteSchema.parse(input);
  const filePath = resolvePath(opts);
  return serialize(async () => {
    const macros = await loadForWrite(filePath, opts);
    const target = macros.find((m) => m.id === id);
    if (target && target.builtin) throw new Error('built-in macros cannot be deleted');
    const next = macros.filter((m) => m.id !== id);
    if (next.length !== macros.length) await writeStore(filePath, next);
    return { ok: true };
  });
}

/**
 * Add/remove one project cwd on a macro. Returns `{ ok: true, macro }` or
 * `{ ok: false, error }`. A macro with '*' is shown everywhere and cannot be
 * narrowed here: `{ ok: false, error: 'macro is shown in every project' }`
 * (enabled=true on a '*' macro is a no-op success).
 */
async function setMacroProject(input, opts = {}) {
  const { id, cwd, enabled } = MacroSetProjectSchema.parse(input);
  const filePath = resolvePath(opts);
  const target = normalizeCwd(cwd);
  return serialize(async () => {
    const macros = await loadForWrite(filePath, opts);
    const idx = macros.findIndex((m) => m.id === id);
    if (idx === -1) return { ok: false, error: `macro not found: ${id}` };
    const macro = macros[idx];
    if (macro.projects.includes(ALL_PROJECTS)) {
      if (enabled) return { ok: true, macro };
      return { ok: false, error: 'macro is shown in every project' };
    }
    if (macro.builtin && !enabled) return { ok: false, error: 'built-in macro visibility cannot be narrowed' };
    const has = macro.projects.includes(target);
    if (enabled === has) return { ok: true, macro };
    // A Project Video tool never gains a second project nor loses its only one.
    if (macro.surface === 'project-video') return { ok: false, error: PROJECT_VIDEO_ONE_PROJECT };
    const projects = enabled ? [...macro.projects, target] : macro.projects.filter((p) => p !== target);
    if (projects.length > 200) return { ok: false, error: 'too many projects' };
    const updated = { ...macro, projects, updatedAt: new Date().toISOString() };
    macros[idx] = updated;
    await writeStore(filePath, macros);
    return { ok: true, macro: updated };
  });
}

/**
 * One project gives up a macro. The macro is deleted when `cwd` was its last
 * project; otherwise only `cwd` is dropped, so one project can never take a
 * button from another. Refuses a built-in, a '*' macro, and a macro not listed
 * for `cwd`. Returns `{ ok: true, deleted, macro }` or `{ ok: false, error }`;
 * when `deleted`, `macro` is the removed copy.
 */
async function removeMacroFromProject(input, opts = {}) {
  const { id, cwd } = MacroRemoveFromProjectSchema.parse(input);
  const filePath = resolvePath(opts);
  const target = normalizeCwd(cwd);
  return serialize(async () => {
    const macros = await loadForWrite(filePath, opts);
    const idx = macros.findIndex((m) => m.id === id);
    if (idx === -1) return { ok: false, error: `macro not found: ${id}` };
    const macro = macros[idx];
    if (macro.builtin) return { ok: false, error: 'built-in macros cannot be deleted' };
    if (macro.projects.includes(ALL_PROJECTS)) {
      return { ok: false, error: `macro ${id} is shown in every project; only the human can remove it, from the HOT KEYS panel` };
    }
    if (!macro.projects.includes(target)) return { ok: false, error: `macro ${id} is not visible to ${target}` };
    const projects = macro.projects.filter((p) => p !== target);
    if (projects.length === 0) {
      await writeStore(filePath, macros.filter((m) => m.id !== id));
      return { ok: true, deleted: true, macro };
    }
    const updated = { ...macro, projects, updatedAt: new Date().toISOString() };
    macros[idx] = updated;
    await writeStore(filePath, macros);
    return { ok: true, deleted: false, macro: updated };
  });
}

module.exports = {
  ALL_PROJECTS,
  VOICE_ID_RE,
  VOICE_SURFACE_ONLY,
  VOICE_NOT_ON_BUILTIN,
  MISSION_SURFACE_ONLY,
  MISSION_NOT_ON_BUILTIN,
  MISSION_AGENT_ONLY,
  FORMER_SHIPPED_AGENTS,
  MACRO_INPUT_MAX_LEN,
  MACRO_PLACEHOLDER_RE,
  MacroInputSchema,
  MacroSchema,
  MacroSaveSchema,
  MacroDeleteSchema,
  MacroSetProjectSchema,
  MacroRemoveFromProjectSchema,
  macroPlaceholders,
  defaultMacroValues,
  renderMacroPrompt,
  macroVisibleIn,
  macroAllowsAutoStart,
  isProjectVideoTool,
  MacroJobSchema,
  listMacros,
  saveMacro,
  deleteMacro,
  setMacroProject,
  removeMacroFromProject,
  defaultFilePath,
  ensureBuiltins,
  widenProjectHomeScope,
  rewriteRetiredAgentNames,
};
