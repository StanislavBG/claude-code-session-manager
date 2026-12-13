/**
 * prdCreate-http-criterion.test.cjs — createPrd writes HTTP_CRITERION_NOTE on
 * an http criterion's body line only (not manual lines, not frontmatter).
 *
 * Run: timeout 120 npx vitest run src/main/lib/prd/__tests__/prdCreate-http-criterion.test.cjs
 */

'use strict';

import { test, expect, beforeEach } from 'vitest';
const fsp = require('node:fs/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../../../config.cjs');
const { createPrd } = require('../prdCreate.cjs');
const { HTTP_CRITERION_NOTE } = require('../prdCriteria.cjs');

let cwd;
let outDir;
let remote;

beforeEach(async () => {
  cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'sm-http-crit-'));
  require('node:fs').mkdirSync(require('node:path').join(cwd, 'session-manager-operations'), { recursive: true }); // project marker (isProjectRoot)
  outDir = path.join(cwd, 'out');
  await fsp.mkdir(outDir, { recursive: true });
  config.addAllowedRoot(cwd);
  let nextNn = 300;
  remote = {
    async allocateParallelGroup() { return nextNn++; },
    async readPrd() { return { ok: false }; },
    async writePrd(slug, body) {
      const p = path.join(outDir, `${slug}.md`);
      await fsp.writeFile(p, body);
      return { ok: true, path: p };
    },
    async listPrds() { return { prds: [], total: 0, limit: 0, offset: 0, hasMore: false }; },
  };
});

test('http criterion line ends with HTTP_CRITERION_NOTE; manual line and frontmatter do not carry it', async () => {
  const r = await createPrd({
    title: 'T http', slug: 'http', estimateMinutes: 10, goal: 'g', cwd,
    acceptanceCriteria: [
      { statement: 'GET /x returns 200', check: { kind: 'http', spec: { url: 'http://127.0.0.1:1337/x', status: 200 } } },
      'manual thing works',
    ],
    implementationNotes: 'n', gate: ['none'],
  }, remote);
  expect(r.ok).toBe(true);
  const text = fs.readFileSync(path.join(outDir, '300-http.md'), 'utf8');
  const lines = text.split('\n');
  const httpLine = lines.find((l) => l.startsWith('- [ ]') && l.includes('GET /x returns 200'));
  const manualLine = lines.find((l) => l.startsWith('- [ ]') && l.includes('manual thing works'));
  expect(httpLine.endsWith(HTTP_CRITERION_NOTE)).toBe(true);
  expect(manualLine).not.toContain(HTTP_CRITERION_NOTE);
  const critLine = lines.find((l) => l.startsWith('criteria:'));
  expect(critLine).toBeTruthy();
  expect(critLine).not.toContain(HTTP_CRITERION_NOTE);
});
