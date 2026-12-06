'use strict';
// Real-browser regressions (fb_mwfvgolj): static 3 s and 4 s clips must not come back 'too-short', and a
// scroll clip's kept MP4 must start when the scripted scroll starts (no cut head, no still head).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { usePlaywrightCache, havePlaywright } = require('./playwrightTestEnv.cjs');
const { capture } = require('../capture.cjs');

const FF = () => process.env.SM_FFMPEG || 'ffmpeg';
function haveFfmpeg() {
  try {
    const r = spawnSync(FF(), ['-version'], { encoding: 'utf8', timeout: 10000 });
    return !r.error && r.status === 0;
  } catch { return false; }
}
function probeSeconds(file) {
  const r = spawnSync(FF(), ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', timeout: 30000 });
  const m = [...String(r.stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].pop();
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}
/** The clip's frame rate from `ffmpeg -i <clip>` stream output (no ffprobe needed). */
function probeFps(file) {
  const r = spawnSync(FF(), ['-hide_banner', '-i', file], { encoding: 'utf8', timeout: 30000 });
  const m = /Video:.*?(\d+(?:\.\d+)?) fps/.exec(String(r.stderr));
  return m ? Number(m[1]) : NaN;
}
const BAR_Y = 600;
const COLS = 64;
const ROWS = 720;
/** scrollY per decoded frame of the kept MP4, read from the black bar's top row (null when not seen). */
function scrollYs(file, frames) {
  const r = spawnSync(FF(), ['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', String(frames),
    '-vf', `scale=${COLS}:${ROWS},format=gray`, '-f', 'rawvideo', '-'], { timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  const buf = r.stdout;
  const size = COLS * ROWS;
  const out = [];
  for (let f = 0; (f + 1) * size <= buf.length; f++) {
    let top = null;
    for (let y = 0; y < ROWS; y++) {
      if (buf[f * size + y * COLS + COLS / 2] < 80) { top = y; break; }
    }
    out.push(top === null ? null : BAR_Y - top);
  }
  return out;
}

usePlaywrightCache();
const ready = havePlaywright() && haveFfmpeg();

describe.skipIf(!ready)('capture clip length (real Chromium + ffmpeg)', () => {
  let server; let url;
  beforeAll(async () => {
    server = http.createServer((q, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      if (q.url === '/bar') {
        res.end(`<!doctype html><body style="margin:0;background:#fff"><div style="height:6000px;position:relative"><div style="position:absolute;left:0;right:0;top:${BAR_Y}px;height:20px;background:#000"></div></div></body>`);
        return;
      }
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
      const fps = probeFps(it.file);
      expect(fps).toBeGreaterThan(0);
      expect(probeSeconds(it.file)).toBeGreaterThanOrEqual(want - 1 / fps - 0.01);
    });
    fs.rmSync(outDir, { recursive: true, force: true });
  }, 240000);

  it('starts every kept scroll clip when the scroll starts', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipstart-'));
    const durationS = 3;
    const scroll = 1800;
    const shots = Array.from({ length: 3 }, () => ({ kind: 'clip', durationS, scroll }));
    const r = await capture({ url: `${url}bar`, outDir, shots, max: 3 });
    expect(r.dropped).toEqual([]);
    expect(r.items).toHaveLength(3);
    for (const it of r.items) {
      const fps = probeFps(it.file);
      expect(fps).toBeGreaterThan(0);
      const ys = scrollYs(it.file, Math.ceil(0.25 * fps) + 1);
      console.log(`clip ${path.basename(it.file)} fps=${fps} scrollY per frame: ${JSON.stringify(ys)}`);
      expect(ys[0]).not.toBeNull();
      expect(ys[0]).toBeLessThanOrEqual(scroll / (durationS * fps));
      const firstMoved = ys.findIndex((y) => y !== null && y > 0);
      expect(firstMoved).toBeGreaterThanOrEqual(0);
      expect(firstMoved).toBeLessThanOrEqual(2); // first motion within 2 frames (<= 0.07 s at 30 fps)
    }
    fs.rmSync(outDir, { recursive: true, force: true });
  }, 240000);
});
