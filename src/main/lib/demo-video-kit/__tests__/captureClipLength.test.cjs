'use strict';
// Real-browser regression: static 3 s and 4 s clips must not come back 'too-short' (fb_mwfvgolj).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { usePlaywrightCache, havePlaywright } = require('./playwrightTestEnv.cjs');
const { capture } = require('../capture.cjs');

function haveFfmpeg() {
  try {
    const r = spawnSync(process.env.SM_FFMPEG || 'ffmpeg', ['-version'], { encoding: 'utf8', timeout: 10000 });
    return !r.error && r.status === 0;
  } catch { return false; }
}
function probeSeconds(file) {
  const ff = process.env.SM_FFMPEG || 'ffmpeg';
  const r = spawnSync(ff, ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', timeout: 30000 });
  const m = [...String(r.stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

usePlaywrightCache();
const ready = havePlaywright() && haveFfmpeg();

describe.skipIf(!ready)('capture clip length (real Chromium + ffmpeg)', () => {
  let server; let url;
  beforeAll(async () => {
    server = http.createServer((_q, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><body style="margin:0"><div style="height:4000px;background:linear-gradient(#fff,#36c)">Clip</div></body>');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}/`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  it('keeps 6 static 3 s clips and 6 static 4 s clips at full length', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliplen-'));
    const shots = [...Array(6).fill(null).map(() => ({ kind: 'clip', durationS: 3, scroll: 0 })),
      ...Array(6).fill(null).map(() => ({ kind: 'clip', durationS: 4, scroll: 0 }))];
    const r = await capture({ url, outDir, shots, max: 12 });
    expect(r.skipped).toBeUndefined();
    expect(r.error).toBeUndefined();
    expect(r.dropped).toEqual([]);
    expect(r.items).toHaveLength(12);
    r.items.forEach((it, i) => {
      const want = shots[i].durationS;
      expect(it).toMatchObject({ kind: 'clip', durationS: want });
      expect(probeSeconds(it.file)).toBeGreaterThanOrEqual(want - 1 / 12);
    });
    fs.rmSync(outDir, { recursive: true, force: true });
  }, 240000);
});
