import { createRequire } from 'node:module';
import { test, expect } from 'vitest';

const require = createRequire(import.meta.url);
const { handleRenderProcessGone, markRecoveryKill } = require('../crashDiagnostics.cjs');
const { noteBreadcrumb } = require('../lib/telemetry/crashTelemetry.cjs');

function mkDeps(t) {
  const lines = []; const reports = [];
  return {
    lines, reports,
    deps: { logs: { writeLine: (l) => lines.push(l) }, lastSample: { totalMb: 900 }, quitting: false, windowAlive: true, uptimeSec: 60, now: () => t + 5000, report: (r) => reports.push(r) },
  };
}

test('recovery-killed renderer reports breadcrumb meta once, then mark is consumed', () => {
  const wc = { id: 7 }; const t = 1_000_000;
  markRecoveryKill(wc);
  noteBreadcrumb(wc.id, { scope: 'renderer-breadcrumb', message: 'chat.hydrate.done', meta: { heapMb: 2100, exchanges: 40 } }, t);
  const a = mkDeps(t);
  handleRenderProcessGone(wc, { reason: 'crashed', exitCode: 132 }, a.deps);
  expect(a.reports).toHaveLength(1);
  expect(a.reports[0].forcedByRecovery).toBe(true);
  expect(a.reports[0].meta).toMatchObject({ lastStage: 'chat.hydrate.done', lastHeapMb: 2100, exitCode: 132, lastCrumbAgeSec: 5 });
  expect(a.lines).toHaveLength(1);
  expect(a.lines[0]).toMatchObject({ scope: 'crash-diag', level: 'error', meta: { forcedByRecovery: true } });

  const b = mkDeps(t);
  handleRenderProcessGone(wc, { reason: 'crashed', exitCode: 132 }, b.deps);
  expect(b.reports[0].forcedByRecovery).toBe(false);
  expect(b.reports[0].meta.lastStage).toBeUndefined();
});

test('unmarked wc never gets breadcrumb fields', () => {
  const wc = { id: 8 }; const t = 2_000_000;
  noteBreadcrumb(wc.id, { scope: 'renderer-breadcrumb', message: 'chat.hydrate.done', meta: { heapMb: 50 } }, t);
  const a = mkDeps(t);
  handleRenderProcessGone(wc, { reason: 'crashed', exitCode: 1 }, a.deps);
  expect(a.reports[0].forcedByRecovery).toBe(false);
  expect(a.reports[0].meta.lastStage).toBeUndefined();
  expect(a.reports[0].meta.lastHeapMb).toBeUndefined();
});
