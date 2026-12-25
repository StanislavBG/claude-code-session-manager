'use strict';

/**
 * missionChildren.cjs — turns an allowed split (missionSplit.cjs planSplit)
 * into child mission PRDs in the parent's Epic, exactly once.
 *
 * The parent's mission record keeps one entry per split in `splits`, newest last:
 *   { requestHash, state, at, children: [{ slug, title, mission, files, share }],
 *     parentRounds, slugs, notCreated, reason? }
 *   state: 'creating' (stored before the batch) -> 'created' | 'failed'.
 * A call that finds 'creating' follows a crash: it adopts the children that
 * exist and creates the rest from the stored plan. Only then is a child adopted;
 * a new request that names an existing child is refused.
 *
 * Only PRDs are created, never an Epic. The children carry no dependsOn, so the
 * plan review hold does not reach them: their briefs came out of a mission loop
 * whose own plan was reviewed. The audit entry says so.
 */

const { schemas } = require('../../ipcSchemas.cjs');
const { bareSlug } = require('../prd/depSlugResolve.cjs');
const { MISSION_LIMITS } = require('./missionBrief.cjs');

const REVIEW_SKIP_REASON = 'the briefs came from a reviewed mission loop';

const errMsg = (e) => (e && e.message ? e.message : String(e));
const refuse = (reason) => ({ ok: false, reason });

/**
 * A maker's text as plain body text: a heading or a fence in it would be read
 * as a section or as the gate of the child PRD.
 */
const asBodyText = (text) => text.replace(/^(\s*)([#`~])/gm, '$1\\$2');
const oneLine = (text) => text.replace(/\s*\n\s*/g, ' ');

/** One child of the plan as a createPrdBatch entry; throws when the PRD schema refuses it. */
function childInput(parent, child) {
  const { outcome, qualities } = child.mission;
  const parsed = schemas.schedulerCreatePrd.safeParse({
    title: child.title,
    slug: `${bareSlug(parent.slug)}-${child.slug}`,
    cwd: parent.cwd,
    sourcePromptId: parent.epicId,
    goal: asBodyText(outcome),
    acceptanceCriteria: qualities.map((q) => `${q.name}: ${oneLine(q.guide)} (pass mark ${q.pass} of ${MISSION_LIMITS.passMax})`),
    implementationNotes: `This is a child mission loop, split off by ${parent.slug}, which waits for it. `
      + 'The judge\'s scores are its check; the parent\'s own gate runs when the parent ends. '
      + 'You start from the base branch: the parent\'s own rounds have not landed there.',
    gate: ['none'],
    ...(child.files.length ? { files: child.files } : {}),
    mission: child.mission,
    // "append" would hang the children behind the validator that waits for the parent.
    disposition: 'new-head',
    ...(parent.agentType ? { agentType: parent.agentType } : {}),
    ...(parent.riskTools?.length ? { riskTools: parent.riskTools } : {}),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`child "${child.slug}" is not a valid PRD: ${issue.path.join('.')}: ${issue.message}`);
  }
  // effort is for in-process callers, so the schema has no such key and drops it.
  return { ...parsed.data, ...(parent.effort ? { effort: parent.effort } : {}) };
}

function batchError(result) {
  const errors = (result?.errors ?? []).map((e) => (e.slug ? `${e.slug}: ${e.error}` : e.error));
  return errors.join('; ') || 'the batch was refused';
}

/** What a finished entry answers, on the call that finished it and on every later one. */
function answer(entry) {
  if (entry.state === 'failed') return refuse(entry.reason);
  const { slugs, children, parentRounds, notCreated } = entry;
  return { ok: true, slugs, children, parentRounds, notCreated };
}

/**
 * createMissionChildren(args) → { ok: true, slugs, children, parentRounds, notCreated }
 *                             | { ok: false, reason }. Never throws.
 *
 * `slugs` are the full slugs of the children that exist; `notCreated` lists
 * { slug, reason } for those a completing batch after a crash could not create.
 * Leave `split` and `requestHash` out to finish or read back the newest split.
 *
 * @param {object} args
 * @param {{ cwd: string, epicId: string, slug: string, agentType?: string|null, planId?: string|null,
 *   riskTools?: string[]|null, effort?: string|null }} args.parent from the parent's row and PRD
 * @param {object} [args.split] planSplit's result
 * @param {string} [args.requestHash] hash of the split request
 * @param {{ readMission: Function, writeMission: Function }} args.store missionStore; a null
 *   answer from writeMission means the record was reset, so nothing is created
 * @param {(inputs: object[], opts: { planId?: string, missionParent: string }) => Promise<any>} args.createBatch
 * @param {(query: object) => Promise<{ prds: object[] }>} args.listPrds live and archived PRDs
 * @param {(kind: string, fields: object) => void} args.audit
 */
async function createMissionChildren({ parent, split, requestHash, store, createBatch, listPrds, audit } = {}) {
  try {
    const { cwd, epicId, slug } = parent;
    const splits = () => store.readMission(cwd, epicId, slug)?.splits ?? [];
    const save = (entry) => {
      const record = store.readMission(cwd, epicId, slug);
      if (!record) return false;
      const others = (record.splits ?? []).filter((s) => s.requestHash !== entry.requestHash);
      return store.writeMission(cwd, { ...record, splits: [...others, entry] }) !== null;
    };
    const note = (kind, fields) => {
      try { audit(kind, { cwd, epicId, parent: slug, ...fields }); } catch { /* trace only */ }
    };
    /** requested slug -> full slug of the parent's children */
    const existing = async () => {
      const { prds } = await listPrds({ cwd, epicId, fields: 'full', limit: Number.MAX_SAFE_INTEGER, fresh: true });
      return new Map(prds.filter((p) => p.missionParent === slug).map((p) => [bareSlug(p.slug), p.slug]));
    };
    const bareOf = (child) => `${bareSlug(slug)}-${child.slug}`;

    const known = splits();
    let entry = requestHash === undefined ? known.at(-1) : known.find((s) => s.requestHash === requestHash);
    if (entry && entry.state !== 'creating') return answer(entry);

    let present = await existing();
    if (!entry) {
      if (!split) return refuse('no split is on record for this mission');
      if (!split.ok) return refuse(split.reason);
      if (typeof requestHash !== 'string' || !requestHash) return refuse('the split has no request hash');
      if (known.some((s) => s.state === 'creating')) return refuse('an earlier split is not finished yet');
      const children = split.children.map((c) => ({ slug: c.slug, title: c.title, mission: c.mission, files: c.files, share: c.share }));
      const taken = children.map((c) => present.get(bareOf(c))).filter(Boolean);
      if (taken.length) return refuse(`already a child of this mission: ${taken.join(', ')}`);
      children.forEach((c) => childInput(parent, c)); // throws before anything is written
      entry = { requestHash, state: 'creating', at: new Date().toISOString(), children, parentRounds: split.parentRounds, slugs: [], notCreated: [] };
      if (!save(entry)) return refuse('the mission record is gone');
    }

    const missing = entry.children.filter((c) => !present.has(bareOf(c)));
    let error = null;
    if (missing.length) {
      try {
        const result = await createBatch(missing.map((c) => childInput(parent, c)), {
          ...(parent.planId ? { planId: parent.planId } : {}), missionParent: slug,
        });
        if (result?.ok) for (const p of result.prds) present.set(p.slug, p.filename.replace(/\.md$/, ''));
        else error = batchError(result);
      } catch (e) {
        error = errMsg(e);
      }
      // What is on disk decides, not the error: a rollback may have left a file.
      if (error) present = await existing().catch(() => present);
    }

    const slugs = entry.children.map((c) => present.get(bareOf(c))).filter(Boolean);
    const notCreated = entry.children.filter((c) => !present.has(bareOf(c))).map((c) => ({ slug: bareOf(c), reason: error }));
    const done = slugs.length
      ? { ...entry, state: 'created', slugs, notCreated }
      : { ...entry, state: 'failed', reason: `the children could not be created: ${error}` };
    // Logged first: a crash in between repeats an entry instead of losing it.
    if (slugs.length) note('mission_children_created', { requestHash: entry.requestHash, planId: parent.planId ?? null, slugs, notCreated, planReview: 'skipped', reason: REVIEW_SKIP_REASON });
    else note('mission_children_failed', { requestHash: entry.requestHash, reason: done.reason });
    // The answer is true either way; with the entry left at 'creating' the next call settles it again.
    try { save(done); } catch (e) { console.warn(`[missionChildren] ${slug}: split outcome not stored: ${errMsg(e)}`); }
    return answer(done);
  } catch (e) {
    return refuse(errMsg(e));
  }
}

module.exports = { createMissionChildren };
