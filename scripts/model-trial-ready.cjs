#!/usr/bin/env node
'use strict';
/**
 * model-trial-ready.cjs — exits 0 once each model-trial arm has >= 15 first-pass
 * validator verdicts (PRD 5993). Reads <home>/model-trial-runs.jsonl (fallback:
 * scheduled-plans/runs/<runId>/<slug>.log, counting only whole lines shaped
 * "[scheduler] model-trial: arm=<trial|control> model=<m> goal=<g>"; *.investigation.log skipped) and
 * <projects>/*\/session-manager-operations/plan-records/*\/*.verdicts.json.
 * Usage: node scripts/model-trial-ready.cjs [--home DIR] [--projects DIR] [--min N]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OPS_ROOT_DIR } = require('../src/main/lib/opsOwnership.cjs');

function readArms(home) {
  /** slug -> Set(arm) recorded at first line only; mixed if a later line disagrees */
  const first = new Map();
  const mixed = new Set();
  const add = (slug, arm) => {
    if (typeof slug !== 'string' || (arm !== 'trial' && arm !== 'control')) return;
    if (!first.has(slug)) first.set(slug, arm);
    else if (first.get(slug) !== arm) mixed.add(slug);
  };
  let raw = null;
  try { raw = fs.readFileSync(path.join(home, 'model-trial-runs.jsonl'), 'utf8'); } catch { raw = null; }
  if (raw !== null) {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line); if (e) add(e.slug, e.arm); } catch { /* skip */ }
    }
  } else {
    const runs = path.join(home, 'scheduled-plans', 'runs');
    const LINE = /^\[scheduler\] model-trial: arm=(trial|control) model=\S+ goal=\S+$/;
    let runIds = [];
    try { runIds = fs.readdirSync(runs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { runIds = []; }
    for (const id of runIds) {
      let files = [];
      try { files = fs.readdirSync(path.join(runs, id)).filter((f) => f.endsWith('.log') && !f.endsWith('.investigation.log')); } catch { continue; }
      for (const f of files) {
        let txt = '';
        try { txt = fs.readFileSync(path.join(runs, id, f), 'utf8'); } catch { continue; }
        const slug = f.slice(0, -'.log'.length);
        for (const line of txt.split('\n')) {
          const m = line.trim().match(LINE);
          if (m) add(slug, m[1]);
        }
      }
    }
  }
  return { first, mixed };
}

function readFirstVerdicts(projects) {
  /** slug -> { at, verdict } earliest */
  const out = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(projects); } catch { return out; }
  for (const d of dirs) {
    const pr = path.join(projects, d, OPS_ROOT_DIR, 'plan-records');
    let epics = [];
    try { epics = fs.readdirSync(pr); } catch { continue; }
    for (const e of epics) {
      let files = [];
      try { files = fs.readdirSync(path.join(pr, e)).filter((f) => f.endsWith('.verdicts.json')); } catch { continue; }
      for (const f of files) {
        let doc;
        try { doc = JSON.parse(fs.readFileSync(path.join(pr, e, f), 'utf8')); } catch { continue; }
        if (!doc || !Array.isArray(doc.verdicts)) continue;
        const at = Date.parse(doc.at) || Infinity;
        for (const v of doc.verdicts) {
          if (!v || typeof v.prd !== 'string') continue;
          if (v.verdict !== 'VERIFIED' && v.verdict !== 'REFUTED') continue;
          const prev = out.get(v.prd);
          if (!prev || at < prev.at) out.set(v.prd, { at, verdict: v.verdict });
        }
      }
    }
  }
  return out;
}

function evaluate({ home, projects, min = 15 }) {
  const { first, mixed } = readArms(home);
  const verdicts = readFirstVerdicts(projects);
  const counts = { trial: 0, control: 0 };
  for (const [slug, arm] of first) {
    if (mixed.has(slug) || !verdicts.has(slug)) continue;
    counts[arm]++;
  }
  return { counts, mixed: [...mixed], ready: counts.trial >= min && counts.control >= min };
}

function main(argv) {
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const home = arg('--home') || process.env.SM_SCHEDULER_HOME || path.join(os.homedir(), '.claude', 'session-manager');
  const projects = arg('--projects') || path.join(os.homedir(), 'Projects');
  const rawMin = arg('--min');
  const min = typeof rawMin === 'string' && /^\d+$/.test(rawMin) ? Number(rawMin) : 15;
  const r = evaluate({ home, projects, min });
  process.stdout.write(`model-trial: trial=${r.counts.trial} control=${r.counts.control} min=${min}${r.mixed.length ? ` mixed=${r.mixed.join(',')}` : ''} ${r.ready ? 'READY' : 'NOT READY'}\n`);
  return r.ready ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { evaluate, main };
