'use strict';
// Demo-video kit capture helper: size-budgeted screenshots and short clips of the live product at one
// URL — 6 shots by default, up to 24 on request (max), clips 2-12 s (default 4 s). Playwright is resolved at runtime via playwrightLoader.cjs (cwd, global npm root,
// npx cache, or an injected loader) and is never installed here. A clip shot with no injected encoder
// is recorded with Playwright's recordVideo and transcoded by ffmpeg (no shell, bounded) to an
// H.264/yuv420p/+faststart MP4 with no audio; ffprobe (no shell, bounded; SM_FFPROBE, else the ffprobe
// beside SM_FFMPEG, else PATH) then checks its length, falling back to ffmpeg's own decode output
// (`-i clip -f null -`) when no ffprobe is usable. A clip is dropped as 'probe-failed' only when neither
// yields a length, and one shorter than durationS minus one frame as 'too-short'. Node builtins only.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadPlaywright: defaultLoader } = require('./playwrightLoader.cjs');

const MAX_SHOTS = 6; // default shot count
const MAX_SHOTS_CAP = 24; // the most a caller may ask for
const IMAGE_BUDGET = 120 * 1024;
const CLIP_BUDGET = 280 * 1024;
const QUALITY_STEPS = [80, 65, 52, 40, 30, 20]; // at most 6 tries
const NAV_TIMEOUT_MS = 30000;
const VIEWPORT = { width: 1280, height: 720 };
const CLIP_MIN_S = 2;
const CLIP_MAX_S = 12;
const CLIP_DEFAULT_S = 4;
const CLIP_SETTLE_MS = 500;
const FFMPEG_TIMEOUT_MS = 60000;
const FFPROBE_TIMEOUT_MS = 15000;
// Step-down ladder for the default clip encoder: width, fps, then quality (crf) — at most 6 tries.
const CLIP_STEPS = Object.freeze([
  { width: 1280, fps: 30, crf: 28 },
  { width: 1280, fps: 24, crf: 32 },
  { width: 960, fps: 24, crf: 34 },
  { width: 960, fps: 20, crf: 37 },
  { width: 720, fps: 15, crf: 40 },
  { width: 640, fps: 12, crf: 44 },
]);

/** Default ffmpeg runner: no shell, bounded by a timeout. Returns spawnSync's result. */
function defaultFfmpeg(args) {
  const bin = process.env.SM_FFMPEG || 'ffmpeg';
  return spawnSync(bin, args, { encoding: 'utf8', timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, shell: false });
}

/**
 * The ffprobe binary to run: SM_FFPROBE when set; else, when SM_FFMPEG is a path, the ffprobe beside it
 * (its basename with 'ffmpeg' swapped for 'ffprobe', e.g. ffmpeg-7.exe -> ffprobe-7.exe, or plain
 * ffprobe[.exe]) if that file exists; else 'ffprobe' from PATH.
 */
function resolveFfprobeBin(env = process.env) {
  if (env.SM_FFPROBE) return env.SM_FFPROBE;
  const ff = env.SM_FFMPEG;
  if (ff && /[\\/]/.test(ff)) {
    const dir = path.dirname(ff);
    const base = path.basename(ff);
    const ext = path.extname(base);
    const names = [];
    if (/ffmpeg/i.test(base)) names.push(base.replace(/ffmpeg/i, (m) => (m === 'FFMPEG' ? 'FFPROBE' : 'ffprobe')));
    names.push(`ffprobe${ext}`);
    for (const n of names) {
      const cand = path.join(dir, n);
      try { if (fs.statSync(cand).isFile()) return cand; } catch { /* not there */ }
    }
  }
  return 'ffprobe';
}

/** Default ffprobe runner: no shell, bounded by a timeout. Returns spawnSync's result. */
function defaultFfprobe(args) {
  return spawnSync(resolveFfprobeBin(), args, { encoding: 'utf8', timeout: FFPROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024, shell: false });
}

function hmsToSeconds(h, m, s) {
  const v = Number(h) * 3600 + Number(m) * 60 + Number.parseFloat(s);
  return Number.isFinite(v) ? v : null;
}

/** Seconds from ffmpeg's stderr: the final `time=HH:MM:SS.ss` progress value, else `Duration:`; or null. */
function parseFfmpegDuration(text) {
  const t = String(text || '');
  let last = null;
  for (const m of t.matchAll(/time=\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)) last = m;
  if (last) return hmsToSeconds(last[1], last[2], last[3]);
  const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(t);
  return d ? hmsToSeconds(d[1], d[2], d[3]) : null;
}

/** A media file's duration in seconds from ffmpeg itself (decode to the null muxer): {seconds} or {reason}. */
function ffmpegDuration(run, file) {
  let r;
  try {
    r = run(['-hide_banner', '-nostdin', '-i', file, '-map', '0:v:0?', '-f', 'null', '-']);
  } catch (e) { return { reason: e && e.message ? e.message : String(e) }; }
  if (!r) return { reason: 'no result' };
  if (r.error) return { reason: r.error.message || String(r.error) };
  const seconds = parseFfmpegDuration(`${r.stderr || ''}\n${r.stdout || ''}`);
  if (seconds === null) return { reason: r.status !== 0 ? `exit ${r.status}: no duration` : 'no duration' };
  return { seconds };
}

/** Clip length via ffprobe, else via ffmpeg's own output; {reason: 'probe-failed: ...'} only when both fail. */
function clipLength(probe, run, file) {
  const viaProbe = probeDuration(probe, file);
  if (!viaProbe.reason) return viaProbe;
  const viaFfmpeg = ffmpegDuration(run, file);
  if (!viaFfmpeg.reason) return viaFfmpeg;
  return { reason: `${viaProbe.reason}; ffmpeg: ${viaFfmpeg.reason}` };
}

/** A media file's duration in seconds via ffprobe: {seconds} or {reason}. */
function probeDuration(probe, file) {
  let r;
  try {
    r = probe(['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file]);
  } catch (e) { return { reason: `probe-failed: ${e && e.message ? e.message : String(e)}` }; }
  const fail = ffmpegFailure(r);
  if (fail) return { reason: `probe-failed: ${fail}` };
  const seconds = Number.parseFloat(String(r.stdout || '').trim());
  if (!Number.isFinite(seconds)) return { reason: 'probe-failed: no duration' };
  return { seconds };
}

function ffmpegFailure(r) {
  if (!r) return 'no result';
  if (r.error) return r.error.message || String(r.error);
  if (r.status !== 0) return `exit ${r.status}: ${String(r.stderr || '').slice(-300)}`;
  return null;
}

function ffmpegAvailable(run) {
  try {
    const r = run(['-hide_banner', '-version']);
    return !ffmpegFailure(r);
  } catch { return false; }
}

/** Monotonic milliseconds (unaffected by wall-clock changes). */
function monoNow() {
  return Number(process.hrtime.bigint()) / 1e6;
}

/** Seconds as an ffmpeg time string, millisecond precision. */
function secs(s) {
  return (Math.max(0, Number(s) || 0)).toFixed(3);
}

/**
 * ffmpeg args for one ladder step. `startS` is an input seek (-ss before -i, accurate when
 * transcoding) that skips the recording's load lead-in; `durationS` caps the output with -t.
 */
function clipArgs(input, output, { width, fps, crf, startS, durationS }) {
  return ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', '-ss', secs(startS), '-i', input, '-t', secs(durationS), '-an',
    '-vf', `fps=${fps},scale=${width}:-2:flags=lanczos`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', output];
}

/** Transcode a recorded clip, stepping width/fps/quality down until it fits; {buf, fps} or {reason}. */
function transcodeToBudget(run, input, outFile, maxWidth, budget, trim) {
  let lastSize = null;
  for (const step of CLIP_STEPS) {
    const width = Math.max(2, Math.min(step.width, maxWidth) & ~1);
    let r;
    try { r = run(clipArgs(input, outFile, { ...step, width, ...trim })); } catch (e) { return { reason: `transcode-failed: ${e.message}` }; }
    const fail = ffmpegFailure(r);
    if (fail) return { reason: `transcode-failed: ${fail}` };
    let buf;
    try { buf = fs.readFileSync(outFile); } catch { return { reason: 'transcode-failed: no output' }; }
    if (buf.length <= budget) return { buf, fps: step.fps };
    lastSize = buf.length;
  }
  try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
  return { reason: `over-budget: smallest ${lastSize} bytes > ${budget}` };
}

/** A clip's length in seconds: 4 when durationS is missing or not a number, else clamped to 2-12. */
function clipDuration(shot) {
  const d = shot.durationS;
  if (typeof d !== 'number' || !Number.isFinite(d)) return CLIP_DEFAULT_S;
  return Math.max(CLIP_MIN_S, Math.min(CLIP_MAX_S, d));
}

function shotViewport(shot) {
  const v = shot.viewport;
  const w = v && Number(v.width);
  const h = v && Number(v.height);
  if (w > 0 && h > 0) return { width: Math.round(w), height: Math.round(h) };
  return { ...VIEWPORT };
}

/** Scroll by `px` pixels spread over `ms`, or just hold when px is 0. */
async function scrollOver(page, px, ms) {
  const steps = px ? Math.max(1, Math.round(ms / 100)) : 0;
  if (!steps) { await page.waitForTimeout(ms); return; }
  const per = px / steps;
  for (let i = 0; i < steps; i++) {
    await page.evaluate((dy) => window.scrollBy(0, dy), per);
    await page.waitForTimeout(ms / steps);
  }
}

function scrollPx(shot) {
  const s = shot.scroll;
  if (typeof s === 'number' && Number.isFinite(s)) return s;
  if (s && typeof s === 'object' && Number.isFinite(Number(s.y))) return Number(s.y);
  return 0;
}

/**
 * Default clip path: fresh recordVideo context, then ffmpeg to a budgeted MP4. {buf, focus} or {reason}.
 * Playwright starts a page's video when ctx.newPage() creates the page, before navigation and the
 * settle wait, so the time from right after newPage() to the start of the scripted scroll is
 * measured and trimmed off: the clip starts on the settled page and lasts durationS. The context
 * is closed once (the close flushes the .webm). The transcoded clip's length is then read with
 * ffprobe, or ffmpeg's own output when no ffprobe is usable; one shorter than durationS minus one
 * frame is dropped as 'too-short'.
 */
async function recordClip({ browser, url, shot, timeout, outDir, outFile, run, probe = defaultFfprobe, now = monoNow }) {
  const viewport = shotViewport(shot);
  const durationS = clipDuration(shot);
  const tmpDir = fs.mkdtempSync(path.join(outDir, '.clip-'));
  try {
    let webm;
    let focus;
    let leadInS = 0;
    let clicked = false;
    let info = { finalUrl: null, passwordField: false };
    try {
      const ctx = await browser.newContext({ viewport, recordVideo: { dir: tmpDir, size: viewport } });
      let closed = false;
      try {
        const page = await ctx.newPage();
        const recStart = now(); // the page's video origin
        page.setDefaultTimeout(timeout);
        await page.goto(url, { timeout, waitUntil: 'load' });
        await page.waitForTimeout(Number(shot.waitMs) >= 0 ? Math.min(Number(shot.waitMs), 10000) : CLIP_SETTLE_MS);
        if (shot.selector) {
          try { await page.locator(shot.selector).first().scrollIntoViewIfNeeded({ timeout }); } catch { /* keep going */ }
        }
        leadInS = Math.max(0, (now() - recStart) / 1000);
        if (shot.click) {
          const half = (durationS * 1000) / 2;
          await scrollOver(page, scrollPx(shot) / 2, half);
          clicked = await tryClick(page, shot.click, timeout);
          await scrollOver(page, scrollPx(shot) / 2, half);
        } else {
          await scrollOver(page, scrollPx(shot), durationS * 1000);
        }
        focus = await focusFor(page, shot, viewport);
        info = await pageInfo(page);
        const video = page.video && page.video();
        if (!video) throw new Error('recordVideo produced no video');
        closed = true;
        await ctx.close(); // flushes the .webm
        webm = await video.path();
      } finally {
        if (!closed) await ctx.close().catch(() => {});
      }
      if (!webm || !fs.existsSync(webm)) throw new Error('recorded video file missing');
    } catch (e) {
      return { reason: `record-failed: ${e && e.message ? e.message : String(e)}` };
    }
    const out = transcodeToBudget(run, webm, outFile, viewport.width, CLIP_BUDGET, { startS: leadInS, durationS });
    if (!out.buf) return out;
    const len = clipLength(probe, run, outFile);
    const minS = durationS - 1 / out.fps;
    if (len.reason || len.seconds < minS) {
      try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
      return { reason: len.reason || 'too-short' };
    }
    return { buf: out.buf, focus, durationS, clicked, ...info };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** Click the first match of `sel` once; true on success, false when missing or unclickable. */
async function tryClick(page, sel, timeout) {
  try {
    await page.locator(sel).first().click({ timeout: Math.min(timeout, 3000) });
    return true;
  } catch { return false; }
}

/** { finalUrl: page.url() after load, passwordField: a visible input[type=password] exists }. */
async function pageInfo(page) {
  let finalUrl = null;
  try { finalUrl = typeof page.url === 'function' ? page.url() : null; } catch { /* keep null */ }
  let passwordField = false;
  try { passwordField = (await page.locator('input[type="password"]').first().isVisible()) === true; } catch { /* false */ }
  return { finalUrl, passwordField };
}

async function defaultEncode(page, { kind, quality }) {
  if (kind !== 'image') return null; // clips without an injected encoder go through recordClip
  return page.screenshot({ type: 'jpeg', quality });
}

/** Step quality down (<= 6 tries) until the buffer fits the budget; null when it never does. */
async function fitBudget(encode, page, kind, budget) {
  const steps = kind === 'image' ? QUALITY_STEPS : [QUALITY_STEPS[0], QUALITY_STEPS[2], QUALITY_STEPS[4]];
  for (let i = 0; i < steps.length && i < 6; i++) {
    const buf = await encode(page, { kind, quality: steps[i] });
    if (!buf) return null;
    if (buf.length <= budget) return buf;
  }
  return null;
}

async function focusFor(page, shot, vp = VIEWPORT) {
  const sel = shot.focusSelector || shot.selector;
  if (sel) {
    try {
      const b = await page.locator(sel).first().boundingBox();
      if (b) return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
    } catch { /* fall through to default */ }
  }
  return { x: Math.round(vp.width * 0.25), y: Math.round(vp.height * 0.25), w: Math.round(vp.width * 0.5), h: Math.round(vp.height * 0.5) };
}

/**
 * Capture shots of `url`: `max` defaults to 6 and is clamped to 24. A shot is `{ kind: 'image' | 'clip',
 * selector?, focusSelector?, scroll?, waitMs?, viewport?, durationS?, click? }`. A clip's durationS
 * defaults to 4 s when missing or not a number and is clamped to 2-12 s. A clip's `click` selector is
 * clicked once halfway through the clip, after the settle; the item says `clicked` (false when the
 * selector is missing or unclickable — the clip is still kept). Every item carries `finalUrl`
 * (page.url() after load) and `passwordField` (a visible input[type=password] exists). When the main
 * page's goto fails, capture() throws that error (the browser is still closed); the returned clip starts on the settled page and lasts durationS
 * (a clip that comes out shorter than durationS minus one frame is dropped as 'too-short').
 * `ffmpeg`, `ffprobe` (runners) and `now` (monotonic ms) are injectable for tests.
 * Returns { items, dropped } or { skipped }.
 */
async function capture({ url, outDir, shots, max = MAX_SHOTS, loadPlaywright, encode, navTimeoutMs, ffmpeg, ffprobe, now } = {}) {
  if (!url || typeof url !== 'string') return { skipped: 'no-url' };
  const pw = (loadPlaywright || (() => defaultLoader()))();
  const resolved = pw && typeof pw.then === 'function' ? await pw : pw;
  const chromium = resolved && resolved.chromium;
  if (!chromium) return { skipped: 'no-playwright' };

  const cap = Math.max(0, Math.min(Number(max) || MAX_SHOTS, MAX_SHOTS_CAP));
  const list = (Array.isArray(shots) && shots.length ? shots : [{}]).slice(0, cap);
  const enc = encode || defaultEncode;
  const timeout = Math.min(Number(navTimeoutMs) || NAV_TIMEOUT_MS, NAV_TIMEOUT_MS);
  fs.mkdirSync(outDir, { recursive: true });

  const run = ffmpeg || defaultFfmpeg;
  let hasFfmpeg = null; // probed once, on the first default-encoded clip
  const items = [];
  const dropped = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    page.setDefaultTimeout(timeout);
    await page.goto(url, { timeout, waitUntil: 'load' }); // the only navigation, to the given URL
    for (let i = 0; i < list.length; i++) {
      const shot = list[i] || {};
      const kind = shot.kind === 'clip' ? 'clip' : 'image';
      const num = String(i + 1).padStart(2, '0');
      if (kind === 'clip' && !encode) {
        if (hasFfmpeg === null) hasFfmpeg = ffmpegAvailable(run);
        if (!hasFfmpeg) { dropped.push({ index: i, kind, reason: 'no-ffmpeg' }); continue; }
        const file = path.join(outDir, `shot-${num}.mp4`);
        const r = await recordClip({ browser, url, shot, timeout, outDir, outFile: file, run, probe: ffprobe || defaultFfprobe, now });
        if (!r.buf) { dropped.push({ index: i, kind, reason: r.reason }); continue; }
        const it = { file, kind, mime: 'video/mp4', bytes: r.buf.length, durationS: r.durationS, focus: r.focus, finalUrl: r.finalUrl, passwordField: r.passwordField };
        if (shot.click) it.clicked = r.clicked;
        items.push(it);
        continue;
      }
      if (shot.selector) {
        try { await page.locator(shot.selector).first().scrollIntoViewIfNeeded({ timeout }); } catch { /* keep going */ }
      }
      const buf = await fitBudget(enc, page, kind, kind === 'image' ? IMAGE_BUDGET : CLIP_BUDGET);
      if (!buf) { dropped.push({ index: i, kind, reason: 'over-budget' }); continue; }
      const file = path.join(outDir, `shot-${num}.${kind === 'image' ? 'jpg' : 'webm'}`);
      fs.writeFileSync(file, buf);
      items.push({ file, kind, mime: kind === 'image' ? 'image/jpeg' : 'video/webm', bytes: buf.length, focus: await focusFor(page, shot), ...(await pageInfo(page)) });
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return { items, dropped };
}

module.exports = { capture, MAX_SHOTS, MAX_SHOTS_CAP, CLIP_MAX_S, IMAGE_BUDGET, CLIP_BUDGET, QUALITY_STEPS, CLIP_STEPS, resolveFfprobeBin, parseFfmpegDuration };
