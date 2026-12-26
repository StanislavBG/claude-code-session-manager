'use strict';

/**
 * epicRepairs.cjs — pure "was this missed PRD repaired later?" rule.
 *
 * A missed PRD (refuted by a validator, or stopped) is repaired when a later
 * PRD whose `fixes` names it finished and passed its own check. `fixes` may
 * name one of these targets for a missed slug:
 *   1. the slug itself;
 *   2. for a `validate-` slug, also each PRD in its `dependsOn`;
 *   3. for a slug that matches no known PRD, also the validator that gave the
 *      verdict.
 * Rule 2 exists because a validator can refute itself after a live check,
 * while its repair names the PRD that was being checked. Rule 3 exists because
 * a validator can make up a label, and `fixes` must resolve to a real PRD, so
 * a repair can only name that validator.
 *
 * Rule 2 is deliberately broad: a passed repair of any ONE dependency counts,
 * because a verdict does not record which dependency the validator's
 * self-refutation was about.
 *
 * No fs, no clock, no mutation of the input.
 */

const { bareSlug } = require('../prd/depSlugResolve.cjs');

const bareList = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s).map(bareSlug) : []);

/**
 * All keys are bare slugs; `links` slugs may still carry their `NN-` prefix.
 *
 * @param {{
 *   verdicts?: Map<string, { verdict: 'verified'|'refuted', t: number, validator: string|null }>,
 *   finishedAt?: Map<string, number>,
 *   live?: Set<string>,
 *   stopped?: Map<string, number>,
 *   links?: { slug: string, fixes: string[], dependsOn: string[] }[],
 * }} [args] `verdicts` = newest per slug; `finishedAt` = newest completed
 *   finish in ms (a stop counts as one); `live` = rows neither finished nor
 *   cancelled; `stopped` = stop time in ms of a PRD that ended failed or
 *   needs_review and has no row left. Such a repair passes only when it was
 *   verified or repaired after its stop.
 * @returns {{ repairedBy(bare: string, sinceMs: number): string[] }}
 */
function makeRepairResolver(args) {
  const verdicts = args?.verdicts instanceof Map ? args.verdicts : new Map();
  const finishedAt = args?.finishedAt instanceof Map ? args.finishedAt : new Map();
  const live = args?.live instanceof Set ? args.live : new Set();
  const stopped = args?.stopped instanceof Map ? args.stopped : new Map();

  /** @type {Map<string, Set<string>>} known PRD -> its dependsOn */
  const depsOf = new Map();
  /** @type {Map<string, Set<string>>} target -> the PRDs whose `fixes` names it */
  const fixersOf = new Map();
  const add = (map, key, values) => {
    if (!map.has(key)) map.set(key, new Set());
    for (const v of values) map.get(key).add(v);
  };
  for (const l of Array.isArray(args?.links) ? args.links : []) {
    if (typeof l?.slug !== 'string' || !l.slug) continue;
    const slug = bareSlug(l.slug);
    add(depsOf, slug, bareList(l.dependsOn));
    for (const target of bareList(l.fixes)) add(fixersOf, target, [slug]);
  }

  const targetsOf = (missed) => {
    const targets = [missed];
    if (missed.startsWith('validate-')) targets.push(...(depsOf.get(missed) ?? []));
    if (!depsOf.has(missed)) {
      const validator = verdicts.get(missed)?.validator;
      if (typeof validator === 'string' && validator) targets.push(validator);
    }
    return targets;
  };

  // `seen` holds each slug's answer for one repairedBy call. A slug is false
  // while it is being worked out, which is what ends a `fixes` cycle.
  const resolve = (missed, sinceMs, seen) => {
    if (!Number.isFinite(sinceMs)) return [];
    const candidates = new Set();
    for (const target of targetsOf(missed)) {
      for (const slug of fixersOf.get(target) ?? []) {
        if (slug !== missed && (live.has(slug) || finishedAt.get(slug) > sinceMs)) candidates.add(slug);
      }
    }
    const repairs = [...candidates].sort();
    return repairs.every((slug) => passed(slug, seen)) ? repairs : [];
  };

  const passed = (slug, seen) => {
    if (seen.has(slug)) return seen.get(slug);
    seen.set(slug, false);
    if (live.has(slug)) return false;
    const v = verdicts.get(slug);
    // A verdict older than the newest finish says nothing about that run.
    const judged = v && v.t >= finishedAt.get(slug);
    if (!judged && !stopped.has(slug)) return false;
    const ok = (judged && v.verdict === 'verified')
      || resolve(slug, judged ? v.t : stopped.get(slug), seen).length > 0;
    seen.set(slug, ok);
    return ok;
  };

  return {
    /** The repairs of `bare` since it was missed at `sinceMs`, sorted; [] when not repaired. */
    repairedBy(bare, sinceMs) {
      if (typeof bare !== 'string' || !bare) return [];
      return resolve(bare, sinceMs, new Map([[bare, false]]));
    },
  };
}

module.exports = { makeRepairResolver };
