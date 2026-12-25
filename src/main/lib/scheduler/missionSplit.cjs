// @ts-check
'use strict';

/**
 * missionSplit.cjs — reads and checks a split request. A maker that finds a part
 * deserving its own rounds ends its round with `.sm-mission/split.json`. This
 * module decides whether the split is allowed and how many rounds each child
 * gets; it starts nothing. Neither export throws.
 *
 * Shapes:
 *   request = { children: [{ slug, title, mission, files? }], why }
 *   parent  = { slug, files, maxRounds, roundsRun }   (maxRounds = current total limit)
 *   tree    = { level, childCount, childSlugs, roundsUsed, roundBudget }
 *   result  = { ok: true, children: [{ slug, title, mission, files, share }], parentRounds }
 *           | { ok: false, reason }
 * `mission` is a raw mission brief; the returned one is normalized, with
 * maxRounds = share. Levels: 1 = queued by a lead, 2 = its children, no deeper.
 */

const fs = require('node:fs');
const path = require('node:path');
const { folderProblem } = require('./missionStore.cjs');
const { normalizeMissionBrief, MISSION_LIMITS } = require('./missionBrief.cjs');

const MAX_LEVEL = 2;
const MAX_CHILDREN = 5;
const MAX_BYTES = 64 * 1024;
const TITLE_MAX = 200;
const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_RE = /[\p{Cc}\u2028\u2029]/u;

/** @param {string} reason */
const refuse = (reason) => ({ ok: false, reason });
/** @param {unknown} v */
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} v */
const isInt = (v) => typeof v === 'number' && Number.isInteger(v);

/**
 * @param {string} dir the mission's working directory
 * @returns {null | { error: string } | { request: unknown }}
 */
function readSplitRequest(dir) {
  try {
    const folder = path.join(dir, '.sm-mission');
    const linked = folderProblem(folder);
    if (linked) return { error: `split.json: not read, .sm-mission is ${linked}` };
    const file = path.join(folder, 'split.json');
    let st;
    try {
      st = fs.lstatSync(file);
    } catch (e) {
      if (e && /** @type {any} */ (e).code === 'ENOENT') return null;
      return { error: 'split.json: could not be read' };
    }
    if (st.isSymbolicLink()) return { error: 'split.json: must not be a symlink' };
    if (!st.isFile()) return { error: 'split.json: must be a file' };
    if (st.size > MAX_BYTES) return { error: 'split.json: over 64 KB' };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { error: 'split.json: not valid JSON' };
    }
    return { request: parsed };
  } catch {
    return { error: 'split.json: could not be read' };
  }
}

/** @param {string} p */
const badPath = (p) => typeof p !== 'string' || p === '' || /^(?:[/\\~]|[a-z]:)/i.test(p) || p.split(/[/\\]/).includes('..');

/**
 * @param {string} f
 * @param {string[]} parentFiles
 */
const covered = (f, parentFiles) =>
  parentFiles.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));

/**
 * @param {{ parent: any, request: any, tree: any }} input
 */
function planSplit(input) {
  try {
    const { parent, request, tree } = input || /** @type {any} */ ({});
    if (!isObj(parent) || !isObj(tree)) return refuse('split: parent or tree missing');
    if (!isObj(request) || !Array.isArray(request.children)) return refuse('children: must be a list');
    const kids = request.children;
    if (kids.length === 0) return refuse('children: must not be empty');
    if (tree.level >= MAX_LEVEL) return refuse(`split: a level ${tree.level} mission cannot split (nothing goes deeper than level ${MAX_LEVEL})`);
    const have = isInt(tree.childCount) ? tree.childCount : 0;
    if (have + kids.length > MAX_CHILDREN) {
      return refuse(`children: at most ${MAX_CHILDREN} per parent over all splits (${have} already, ${kids.length} asked)`);
    }

    const taken = new Set(Array.isArray(tree.childSlugs) ? tree.childSlugs : []);
    const seen = new Set();
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (!isObj(k)) return refuse(`children[${i}]: must be an object`);
      if (typeof k.slug !== 'string' || !KEBAB_RE.test(k.slug) || /^\d/.test(k.slug)) {
        return refuse(`children[${i}].slug: must be kebab-case without a numeric prefix`);
      }
      if (seen.has(k.slug)) return refuse(`children[${i}].slug: duplicate slug "${k.slug}"`);
      if (taken.has(k.slug)) return refuse(`children[${i}].slug: "${k.slug}" is already used by a child of this parent`);
      seen.add(k.slug);
      if (typeof k.title !== 'string' || k.title.trim() === '') return refuse(`children[${i}].title: is missing`);
      if (k.title.length > TITLE_MAX) return refuse(`children[${i}].title: over ${TITLE_MAX} characters`);
      if (CONTROL_RE.test(k.title)) return refuse(`children[${i}].title: must be one line without control characters`);
      if (!isObj(k.mission)) return refuse(`children[${i}].mission: must be a brief object`);
      if (k.files !== undefined) {
        if (!Array.isArray(k.files) || k.files.some(badPath)) {
          return refuse(`children[${i}].files: must be repo-relative paths without '..'`);
        }
        if (Array.isArray(parent.files)) {
          const out = k.files.find((/** @type {string} */ f) => !covered(f, parent.files));
          if (out !== undefined) return refuse(`children[${i}].files: "${out}" is outside the parent's files`);
        }
      }
    }

    const n = kids.length;
    const remaining = Number(tree.roundBudget) - Number(tree.roundsUsed);
    if (!Number.isFinite(remaining) || remaining < n + 1) {
      return refuse(`rounds: ${Number.isFinite(remaining) ? remaining : 0} left in the shared budget; need ${n + 1} (one per child and one for the parent)`);
    }
    const base = Math.floor((remaining - 1) / n);
    const extra = remaining - 1 - base * n;
    let sum = 0;
    const children = [];
    for (let i = 0; i < n; i++) {
      const k = kids[i];
      let share = base + (i < extra ? 1 : 0);
      share = Math.min(MISSION_LIMITS.roundsMax, share);
      if (isInt(k.mission.maxRounds) && k.mission.maxRounds >= 1) share = Math.min(share, k.mission.maxRounds);
      share = Math.max(1, share);
      sum += share;
      const raw = { ...k.mission, maxRounds: share };
      if (isInt(raw.noGainRounds)) raw.noGainRounds = Math.min(raw.noGainRounds, share);
      const r = normalizeMissionBrief(raw);
      if (!r.ok) return refuse(`children[${i}].mission.${r.error}`);
      const files = Array.isArray(k.files)
        ? [...k.files]
        : Array.isArray(parent.files) ? [...parent.files] : [];
      children.push({ slug: k.slug, title: k.title, mission: r.value, files, share });
    }
    const parentLeft = Number(parent.maxRounds) - Number(parent.roundsRun);
    const parentRounds = Math.min(parentLeft, remaining - sum);
    if (!Number.isFinite(parentRounds) || parentRounds < 1) return refuse('rounds: no round left for the parent after the split');
    return { ok: true, children, parentRounds };
  } catch {
    return refuse('split: request could not be checked');
  }
}

module.exports = { readSplitRequest, planSplit };
