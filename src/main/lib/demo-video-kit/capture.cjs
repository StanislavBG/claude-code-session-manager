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
const os = require('os');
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
// Held after the scripted motion, before ctx.close(), so ffmpeg's -t always has frames to fill durationS;
// it is cut off by -t. (The .webm's t=0 is Playwright's first screencast frame, 0.1-0.3 s after
// newPage(), so a wall-clock lead-in is only the fallback origin; see findMarkerEnd.)
const CLIP_TAIL_MS = 1500;
// The clip origin marker: a full-viewport two-tone overlay (left half magenta, right half green) painted for MARKER_MS right before the
// scripted motion, then removed. The kept clip starts on the first decoded .webm frame after the last
// two-tone frame, so the marker never appears in it and the origin does not depend on seeing motion.
const MARKER_ID = '__sm_clip_origin_marker';
const MARKER_MS = 250;
// Held after the marker is removed, before motion: the screencast lags paint by up to ~80 ms (measured
// 12-5), so without it the first unmarked frame can already show the first scroll step. The page
// measures this hold (plus the trailing rAF) and the trim point adds it, so the kept clip starts at the motion.
const MARKER_GAP_MS = 120;
// Kept back from the measured gap so the trim never lands past the first scroll step (screencast frames
// are emitted irregularly; one step = 100 ms of motion).
const MARKER_TRIM_MARGIN_MS = 40;
const FFMPEG_TIMEOUT_MS = 60000;
const FFPROBE_TIMEOUT_MS = 15000;
// Step-down ladder for the default clip encoder: width, fps, then quality (crf) — at most 6 tries.
const CLIP_STEPS = Object.freeze([
  { width: 1280, fps: 25, crf: 28 }, // top fps = the ~25 fps screencast rate: no upsampled repeat frames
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
  } catch (e) { return { reason: firstLine(e) }; }
  if (!r) return { reason: 'no result' };
  if (r.error) return { reason: firstLine(r.error) };
  const seconds = parseFfmpegDuration(`${r.stderr || ''}\n${r.stdout || ''}`);
  if (seconds === null) return { reason: r.status !== 0 ? `${ffmpegFailure(r)} (no duration)` : 'no duration' };
  return { seconds };
}

/** Clip length via ffprobe, else via ffmpeg's own output; {reason: 'probe-failed: ...'} only when both fail. */
function clipLength(probe, run, file) {
  const viaProbe = probeDuration(probe, file);
  if (!viaProbe.reason) return viaProbe;
  const viaFfmpeg = ffmpegDuration(run, file);
  if (!viaFfmpeg.reason) return viaFfmpeg;
  return { reason: `${flat(viaProbe.reason)}; ffmpeg: ${flat(viaFfmpeg.reason)}` };
}

/** A media file's duration in seconds via ffprobe: {seconds} or {reason}. */
function probeDuration(probe, file) {
  let r;
  try {
    r = probe(['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file]);
  } catch (e) { return { reason: `probe-failed: ${firstLine(e)}` }; }
  const fail = ffmpegFailure(r);
  if (fail) return { reason: `probe-failed: ${fail}` };
  const seconds = Number.parseFloat(String(r.stdout || '').trim());
  if (!Number.isFinite(seconds)) return { reason: 'probe-failed: no duration' };
  return { seconds };
}

function ffmpegFailure(r) {
  if (!r) return 'no result';
  if (r.error) return firstLine(r.error);
  if (r.status !== 0) {
    const lines = String(r.stderr || '').split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
    const last = lines.length ? lines[lines.length - 1].slice(-300) : '';
    return last ? `exit ${r.status}: ${last}` : `exit ${r.status}`;
  }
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
    try { r = run(clipArgs(input, outFile, { ...step, width, ...trim })); } catch (e) { return { reason: `transcode-failed: ${firstLine(e)}` }; }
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

// Time kept at the end of every scroll clip: the motion finishes this long before `ms` and the final
// scrollY is held, so the kept clip ends on the final position even when CPU load delays screencast
// frames (100 ms was too little under a full test run: last kept frame 1738 of 1800).
const SCROLL_END_LEAD_MIN_MS = 400;
const SCROLL_END_LEAD_FRACTION = 0.15;
function scrollEndLeadMs(ms) {
  return Math.max(SCROLL_END_LEAD_MIN_MS, SCROLL_END_LEAD_FRACTION * ms);
}
/**
 * Scroll by `px` pixels spread over `ms` minus scrollEndLeadMs(ms), then hold the final position for the
 * rest of `ms`; just hold when px is 0. The motion runs as one in-page requestAnimationFrame loop that
 * sets scrollY from elapsed time (one page.evaluate awaiting the end), so evaluate latency never
 * stretches the scroll past `ms` or stalls frames.
 */
async function scrollOver(page, px, ms) {
  if (!px) { await page.waitForTimeout(ms); return; }
  const motionMs = Math.max(0, ms - scrollEndLeadMs(ms));
  await page.evaluate(({ px: dy, ms: dur }) => new Promise((resolve) => {
    const y0 = window.scrollY;
    const t0 = performance.now();
    const tick = (t) => {
      const f = dur > 0 ? Math.min(1, Math.max(0, (t - t0) / dur)) : 1;
      window.scrollTo(0, y0 + dy * f);
      if (f >= 1) resolve(undefined); else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), { px, ms: motionMs });
  if (ms > motionMs) await page.waitForTimeout(ms - motionMs);
}

function scrollPx(shot) {
  const s = shot.scroll;
  if (typeof s === 'number' && Number.isFinite(s)) return s;
  if (s && typeof s === 'object' && Number.isFinite(Number(s.y))) return Number(s.y);
  return 0;
}

/**
 * Paint the origin marker, hold it MARKER_MS, remove it and wait two animation frames so the first
 * unmarked frame is painted, plus MARKER_GAP_MS so the screencast emits it before any motion.
 * Returns {gapMs} = ms measured in the page from the first unmarked paint to the motion start, or null
 * on any injection failure.
 */
async function paintOriginMarker(page) {
  try {
    const ok = await page.evaluate(([id, ms, gap]) => new Promise((resolve) => {
      const raf = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));
      const d = document.createElement('div');
      d.id = id;
      d.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:linear-gradient(to right,#ff00ff 50%,#00ff00 50%)');
      (document.body || document.documentElement).appendChild(d);
      raf(() => setTimeout(() => {
        d.remove();
        requestAnimationFrame(() => {
          const t0 = performance.now(); // the first unmarked frame is being painted
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - t0), gap));
        });
      }, ms));
    }), [MARKER_ID, MARKER_MS, MARKER_GAP_MS]);
    return typeof ok === 'number' && Number.isFinite(ok) && ok >= 0 ? { gapMs: ok } : null;
  } catch { return null; }
}

/** showinfo `mean:[G B R]` (gbrp) of the marker's left half (magenta) and right half (green). */
function isMarkerLeft(g, b, r) { return g < 60 && b > 195 && r > 195; }
function isMarkerRight(g, b, r) { return g > 195 && b < 60 && r < 60; }

/**
 * The recording's origin: decode the .webm (ffmpeg, no shell, bounded) to per-frame means of each half
 * and return {seconds} = pts of the first frame after the last two-tone marker frame (left magenta AND
 * right green; a solid page in either color is not a marker), or {reason}.
 */
function findMarkerEnd(run, webm) {
  let r;
  try {
    r = run(['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-i', webm, '-an',
      '-filter_complex', '[0:v]scale=64:36,format=gbrp,split[a][b];[a]crop=32:36:0:0,showinfo@L[l];[b]crop=32:36:32:0,showinfo@R[r]',
      '-map', '[l]', '-fps_mode', 'passthrough', '-f', 'null', '-',
      '-map', '[r]', '-fps_mode', 'passthrough', '-f', 'null', '-']);
  } catch (e) { return { reason: firstLine(e) }; }
  const fail = ffmpegFailure(r);
  if (fail) return { reason: fail };
  const halves = { L: new Map(), R: new Map() };
  for (const m of String(r.stderr || '').matchAll(/\[showinfo@([LR]) [^\n]*?pts_time:\s*(-?[\d.]+)[^\n]*?mean:\[(\d+) (\d+) (\d+)\]/g)) {
    const g = Number(m[3]); const b = Number(m[4]); const rr = Number(m[5]);
    halves[m[1]].set(m[2], { t: Number(m[2]), hit: m[1] === 'L' ? isMarkerLeft(g, b, rr) : isMarkerRight(g, b, rr) });
  }
  const frames = [...halves.L.entries()].map(([k, l]) => ({ t: l.t, marker: l.hit && !!(halves.R.get(k) || {}).hit }));
  let last = -1;
  frames.forEach((f, i) => { if (f.marker) last = i; });
  if (last < 0) return { reason: 'marker not found' };
  const next = frames[last + 1];
  if (!next || !Number.isFinite(next.t)) return { reason: 'no frame after marker' };
  return { seconds: next.t };
}

/**
 * Default clip path: fresh recordVideo context, then ffmpeg to a budgeted MP4. {buf, focus} or {reason}.
 * Playwright starts a page's video when ctx.newPage() creates the page, before navigation and the
 * settle wait. Right after load + settle + selector scroll a short magenta marker is painted and
 * removed (paintOriginMarker); the .webm is decoded and the clip is cut at the first frame after the
 * marker (findMarkerEnd), which is the start of the scripted motion (or of the hold, for static and
 * click-only shots). When that origin cannot be measured, the wall-clock time from right after
 * newPage() to the motion start is used instead. The context is closed once (the close flushes the
 * .webm). The transcoded clip's length is then read with ffprobe, or ffmpeg's own output when no
 * ffprobe is usable; one shorter than durationS minus one frame is dropped as 'too-short'.
 * CLIP_TAIL_MS is held after the motion and trimmed off by -t.
 */
async function recordClip({ newContext, url, shot, timeout, outDir, outFile, run, probe = defaultFfprobe, now = monoNow }) {
  const viewport = shotViewport(shot);
  const durationS = clipDuration(shot);
  const tmpDir = fs.mkdtempSync(path.join(outDir, '.clip-'));
  try {
    let webm;
    let focus;
    let leadInS = 0;
    let marked = null;
    let clicked = false;
    let info = { finalUrl: null, passwordField: false };
    let clickUrl = null;
    try {
      const ctx = await newContext({ viewport, recordVideo: { dir: tmpDir, size: viewport } });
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
        info = await pageInfo(page); // right after load + settle, before any click
        marked = await paintOriginMarker(page);
        leadInS = Math.max(0, (now() - recStart) / 1000); // wall-clock fallback origin: the motion start
        if (shot.click) {
          const half = (durationS * 1000) / 2;
          await scrollOver(page, scrollPx(shot) / 2, half);
          clicked = await tryClick(page, shot.click, timeout);
          await scrollOver(page, scrollPx(shot) / 2, half);
        } else {
          await scrollOver(page, scrollPx(shot), durationS * 1000);
        }
        await page.waitForTimeout(CLIP_TAIL_MS); // room for the late video origin; trimmed by -t
        focus = await focusFor(page, shot, viewport);
        const after = await pageInfo(page);
        info = { finalUrl: info.finalUrl, passwordField: info.passwordField || after.passwordField };
        if (shot.click && after.finalUrl && after.finalUrl !== info.finalUrl) clickUrl = after.finalUrl;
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
      return { reason: `record-failed: ${firstLine(e)}` };
    }
    const origin = marked ? findMarkerEnd(run, webm) : { reason: 'marker not painted' };
    const startS = origin.reason ? leadInS : origin.seconds + Math.max(0, marked.gapMs - MARKER_TRIM_MARGIN_MS) / 1000;
    const out = transcodeToBudget(run, webm, outFile, viewport.width, CLIP_BUDGET, { startS, durationS });
    if (!out.buf) return out;
    const len = clipLength(probe, run, outFile);
    const minS = durationS - 1 / out.fps;
    if (len.reason || len.seconds < minS) {
      try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
      return { reason: len.reason || 'too-short' };
    }
    return { buf: out.buf, focus, durationS, clicked, ...info, ...(clickUrl ? { clickUrl } : {}) };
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
 * (page.url() after load and settle, before a clip's click) and `passwordField` (a visible
 * input[type=password] exists, before or after a clip's click); a clip whose click moved the page to
 * another URL also carries `clickUrl`. With signIn omitted or false, when the main page's goto
 * fails, capture() throws that error (the browser is still closed); the returned clip starts on the settled page and lasts durationS
 * (a clip that comes out shorter than durationS minus one frame is dropped as 'too-short').
 * `ffmpeg`, `ffprobe` (runners) and `now` (monotonic ms) are injectable for tests.
 *
 * `signIn` (optional): omitted = the behaviour above. `false` = fresh context, no profile; a sign-in
 * screen returns { skipped: 'sign-in-required' }. `true` = record from the kept profile
 * RECORDING_PROFILE_DIR (or `profileDir`) — headless when already signed in; on a sign-in screen it
 * reopens the profile headed and waits up to `signInTimeoutMs` for the human to sign in by hand,
 * then records in that same browser. Never fills, reads or stores credentials; the login is never
 * recorded. Errors come back as { error } (no-display, sign-in timed out, sign-in window closed,
 * browser-launch-failed: <msg> (also a failing profile mkdir or lock write), recording-profile-in-use,
 * page-load-failed: <msg> (the first load or the re-navigation after sign-in failed)).
 * Returns { items, dropped } or { skipped } or { error }.
 */
async function capture(opts = {}) {
  const { url, loadPlaywright, signIn } = opts;
  if (!url || typeof url !== 'string') return { skipped: 'no-url' };
  const pw = (loadPlaywright || (() => defaultLoader()))();
  const resolved = pw && typeof pw.then === 'function' ? await pw : pw;
  const chromium = resolved && resolved.chromium;
  if (!chromium) return { skipped: 'no-playwright' };
  fs.mkdirSync(opts.outDir, { recursive: true });
  const timeout = Math.min(Number(opts.navTimeoutMs) || NAV_TIMEOUT_MS, NAV_TIMEOUT_MS);
  if (signIn === true) return captureSignedIn(chromium, opts, timeout);

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT });
    page.setDefaultTimeout(timeout);
    await page.goto(url, { timeout, waitUntil: 'load' }); // the only navigation, to the given URL
    if (signIn === false) {
      await page.waitForTimeout(CLIP_SETTLE_MS);
      if (await isSignInScreen(page, url)) return { skipped: 'sign-in-required' };
    }
    return await recordShots({ ...opts, page, timeout, newContext: (o) => browser.newContext(o) });
  } finally {
    await browser.close().catch(() => {});
  }
}

/** The shot loop over a loaded `page`; clip contexts come from `newContext`. Returns { items, dropped }. */
async function recordShots({ url, outDir, shots, max = MAX_SHOTS, encode, ffmpeg, ffprobe, now, page, timeout, newContext }) {
  const cap = Math.max(0, Math.min(Number(max) || MAX_SHOTS, MAX_SHOTS_CAP));
  const list = (Array.isArray(shots) && shots.length ? shots : [{}]).slice(0, cap);
  const enc = encode || defaultEncode;
  const run = ffmpeg || defaultFfmpeg;
  let hasFfmpeg = null; // probed once, on the first default-encoded clip
  const items = [];
  const dropped = [];
  for (let i = 0; i < list.length; i++) {
    const shot = list[i] || {};
    const kind = shot.kind === 'clip' ? 'clip' : 'image';
    const num = String(i + 1).padStart(2, '0');
    if (kind === 'clip' && !encode) {
      if (hasFfmpeg === null) hasFfmpeg = ffmpegAvailable(run);
      if (!hasFfmpeg) { dropped.push({ index: i, kind, reason: 'no-ffmpeg' }); continue; }
      const file = path.join(outDir, `shot-${num}.mp4`);
      const r = await recordClip({ newContext, url, shot, timeout, outDir, outFile: file, run, probe: ffprobe || defaultFfprobe, now });
      if (!r.buf) { dropped.push({ index: i, kind, reason: r.reason }); continue; }
      const it = { file, kind, mime: 'video/mp4', bytes: r.buf.length, durationS: r.durationS, focus: r.focus, finalUrl: r.finalUrl, passwordField: r.passwordField };
      if (shot.click) it.clicked = r.clicked;
      if (r.clickUrl) it.clickUrl = r.clickUrl;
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
  return { items, dropped };
}

// ---- signIn: kept recording profile -------------------------------------------------------------

const RECORDING_PROFILE_DIR = path.join(os.homedir(), '.claude', 'session-manager', 'recording-browser');
const SIGN_IN_TIMEOUT_MS = 300000;
const SIGN_IN_POLL_MS = 1000;
const SIGN_IN_DONE_POLLS = 3;
const AUTH_PATH_RE = /login|signin|sign-in|auth|verify|mfa|2fa/i;
const BANNER_TEXT = 'Session Manager is waiting for a one-time sign-in that is not recorded.';
const BANNER_ID = '__sm_sign_in_banner';

/** host with a leading 'www.' dropped (protocol ignored, so an http->https upgrade is the same host). */
function normHost(u) {
  try { return new URL(u).host.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}
function urlPath(u) {
  try { return new URL(u).pathname; } catch { return ''; }
}
function currentUrl(page) {
  try { return typeof page.url === 'function' ? page.url() : null; } catch { return null; }
}
async function passwordVisible(page) {
  try { return (await page.locator('input[type="password"]').first().isVisible()) === true; } catch { return false; }
}

/** A sign-in screen: a visible password field, or the page left the target's host. */
async function isSignInScreen(page, target) {
  if (await passwordVisible(page)) return true;
  const fin = currentUrl(page);
  return !!fin && normHost(fin) !== normHost(target);
}

/** Signed in: no password field, the target host, and not on an auth-looking path (unless the target is). */
async function signInDone(page, target) {
  if (await passwordVisible(page)) return false;
  const fin = currentUrl(page);
  if (!fin || normHost(fin) !== normHost(target)) return false;
  if (AUTH_PATH_RE.test(urlPath(fin)) && !AUTH_PATH_RE.test(urlPath(target))) return false;
  return true;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

/** Take the profile lock (`<profileDir>/.sm-recording.lock`, holds our pid); reclaims a dead holder's lock. */
function takeProfileLock(lockFile) {
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let pid = NaN;
      try { pid = Number.parseInt(fs.readFileSync(lockFile, 'utf8'), 10); } catch { /* vanished */ }
      if (pidAlive(pid)) return false;
      try { fs.rmSync(lockFile, { force: true }); } catch { /* retry */ }
    }
  }
  return false;
}

function defaultOnWaiting({ url, timeoutMs }) {
  process.stderr.write(`capture: waiting up to ${Math.round(timeoutMs / 1000)} s for a one-time sign-in at ${url} in the opened browser window (not recorded)\n`);
}

async function showBanner(page) {
  try {
    await page.evaluate(([id, text]) => {
      if (document.getElementById(id)) return;
      const d = document.createElement('div');
      d.id = id;
      d.textContent = text;
      d.setAttribute('style', 'position:fixed;top:0;left:0;right:0;z-index:2147483647;padding:8px 12px;background:#1d4ed8;color:#fff;font:14px sans-serif;text-align:center;pointer-events:none');
      (document.body || document.documentElement).appendChild(d);
    }, [BANNER_ID, BANNER_TEXT]);
  } catch { /* navigating; next poll retries */ }
}

// First line of an error's message: Playwright appends a multi-line 'Call log'.
function firstLine(e) {
  const msg = e && e.message ? e.message : String(e);
  const line = String(msg).trim().split(/[\r\n]+/)[0].trim().slice(0, 300);
  return line || 'unknown error';
}
/** A reason string flattened to one line (whitespace runs incl. newlines become one space). */
function flat(s) { return String(s).replace(/\s*[\r\n]+\s*/g, ' ').trim(); }
const launchErr = (e) => ({ error: `browser-launch-failed: ${firstLine(e)}` });
const loadErr = (e) => ({ error: `page-load-failed: ${firstLine(e)}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function firstPage(context) {
  const open = typeof context.pages === 'function' ? context.pages() : [];
  return open && open[0] ? open[0] : context.newPage();
}

async function captureSignedIn(chromium, opts, timeout) {
  const { url } = opts;
  const profileDir = opts.profileDir || RECORDING_PROFILE_DIR;
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const signInTimeoutMs = Number(opts.signInTimeoutMs) > 0 ? Number(opts.signInTimeoutMs) : SIGN_IN_TIMEOUT_MS;
  const pollMs = Number(opts.pollMs) >= 0 ? Number(opts.pollMs) : SIGN_IN_POLL_MS;
  const onWaiting = typeof opts.onWaiting === 'function' ? opts.onWaiting : defaultOnWaiting;
  // Inside the profile dir, so SANDBOX_SECRET_PATHS covers the lock with the profile.
  const lockFile = path.join(profileDir, '.sm-recording.lock');
  let locked;
  try {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    locked = takeProfileLock(lockFile);
  } catch (e) { return launchErr(e); }
  if (!locked) return { error: 'recording-profile-in-use' };
  let context = null;
  try {
    try {
      context = await chromium.launchPersistentContext(profileDir, { headless: true, viewport: VIEWPORT });
    } catch (e) { return launchErr(e); }
    let page = await firstPage(context);
    page.setDefaultTimeout(timeout);
    try { await page.goto(url, { timeout, waitUntil: 'load' }); } catch (e) { return loadErr(e); }
    await page.waitForTimeout(CLIP_SETTLE_MS);
    if (await isSignInScreen(page, url)) {
      await context.close().catch(() => {});
      context = null;
      if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) return { error: 'no-display' };
      try {
        context = await chromium.launchPersistentContext(profileDir, { headless: false, viewport: VIEWPORT });
      } catch (e) { return launchErr(e); }
      let closed = false;
      if (typeof context.on === 'function') context.on('close', () => { closed = true; });
      page = await firstPage(context);
      page.setDefaultTimeout(timeout);
      await page.goto(url, { timeout, waitUntil: 'load' }).catch(() => {});
      onWaiting({ url, timeoutMs: signInTimeoutMs });
      const deadline = Date.now() + signInTimeoutMs;
      let streak = 0;
      for (;;) {
        const pageClosed = typeof page.isClosed === 'function' && page.isClosed();
        if (closed || pageClosed) { context = closed ? null : context; return { error: 'sign-in window closed' }; }
        await showBanner(page);
        streak = (await signInDone(page, url)) ? streak + 1 : 0;
        if (streak >= SIGN_IN_DONE_POLLS) break;
        if (Date.now() >= deadline) return { error: 'sign-in timed out' };
        await sleep(pollMs);
      }
      try { await page.goto(url, { timeout, waitUntil: 'load' }); } catch (e) { return loadErr(e); } // fresh document: no banner
      await page.waitForTimeout(CLIP_SETTLE_MS);
    }
    const ctx = context;
    // Clip contexts live in the same browser process; the storage state stays in memory only.
    const newContext = async (o) => {
      const browser = typeof ctx.browser === 'function' ? ctx.browser() : null;
      if (!browser) throw new Error('no browser for the signed-in context');
      return browser.newContext({ ...o, storageState: await ctx.storageState() });
    };
    return await recordShots({ ...opts, page, timeout, newContext });
  } finally {
    if (context) await context.close().catch(() => {});
    try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  }
}

module.exports = { capture, RECORDING_PROFILE_DIR, MAX_SHOTS, MAX_SHOTS_CAP, CLIP_MAX_S, IMAGE_BUDGET, CLIP_BUDGET, QUALITY_STEPS, CLIP_STEPS, CLIP_TAIL_MS, MARKER_MS, resolveFfprobeBin, parseFfmpegDuration, clipLength, transcodeToBudget };
