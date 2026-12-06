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
// newPage(), so a wall-clock lead-in is only the fallback origin; see findMarkers.)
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
// A 1 px near-transparent corner pixel repainted every NUDGE_MS while the final scrollY is held: the
// screencast acks frames one at a time and drops those painted meanwhile, so under CPU load the frame
// with the final scrollY can be dropped and, with no further damage, never reach the .webm before the
// end marker. The nudge keeps fresh frames of the held position coming; paintEndMarker removes it.
const NUDGE_ID = '__sm_clip_hold_nudge';
const NUDGE_MS = 60;
const NUDGE_STYLE = 'position:fixed;right:0;bottom:0;width:1px;height:1px;z-index:2147483647;pointer-events:none;background:#808080;opacity:0.02';
// A scroll shot's origin marker is removed by the scroll's own evaluate, which then holds the start
// scrollY this long before the motion: no node round trip sits between the first unmarked frame and the
// motion, so the cut lands on the first unmarked frame (gap - MARKER_TRIM_MARGIN_MS ~ 0) and needs no
// page-time-to-pts conversion; the hold (at least 2 painted frames) covers one dropped screencast frame.
const SCROLL_START_HOLD_MS = 40;
// The clip end marker: the origin marker's colors reversed (left green, right magenta), painted for MARKER_MS right after the scripted motion and its final hold.
const END_MARKER_ID = '__sm_clip_end_marker';
const ORIGIN_GRADIENT = 'linear-gradient(to right,#ff00ff 50%,#00ff00 50%)';
const END_GRADIENT = 'linear-gradient(to right,#00ff00 50%,#ff00ff 50%)';
// A kept span (origin end to end-marker start) is retimed to durationS only by a factor in this range.
const STRETCH_MIN = 0.5;
const STRETCH_MAX = 2;
// Kept back from the measured gap so the trim never lands past the first moved frame: the scroll is one
// in-page requestAnimationFrame loop that sets scrollY from elapsed time every painted frame, and the
// screencast emits those frames irregularly (one ~40 ms frame may be dropped), so the cut stays a frame early.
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
function defaultFfmpeg(args, opts = {}) {
  const bin = process.env.SM_FFMPEG || 'ffmpeg';
  const t = Number(opts && opts.timeout) > 0 ? Number(opts.timeout) : FFMPEG_TIMEOUT_MS;
  return spawnSync(bin, args, { encoding: 'utf8', timeout: t, maxBuffer: 16 * 1024 * 1024, shell: false });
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
 * transcoding) that skips the recording's load lead-in; `durationS` caps the output with -t. An
 * optional `stretch` factor retimes the input from its first kept frame (setpts=(PTS-STARTPTS)*stretch,
 * before fps=) so a measured span
 * fills exactly durationS; without it the args are unchanged.
 */
function clipArgs(input, output, { width, fps, crf, startS, durationS, stretch }) {
  const retime = typeof stretch === 'number' && Number.isFinite(stretch) ? `setpts=(PTS-STARTPTS)*${Number(stretch.toFixed(6))},` : '';
  return ['-hide_banner', '-nostats', '-loglevel', 'error', '-y', '-ss', secs(startS), '-i', input, '-t', secs(durationS), '-an',
    '-vf', `${retime}fps=${fps},scale=${width}:-2:flags=lanczos`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', output];
}

/**
 * Transcode a recorded clip, stepping width/fps/quality down until it fits; {buf, fps} or {reason}.
 * `trim` = {startS, durationS, stretch?} (see clipArgs).
 */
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
// frames. The in-page rAF loop reaches the final scrollY at `ms - lead`; the hold nudge then repaints so a
// late screencast still emits the final position (a 100 ms lead lost it under a full test run).
const SCROLL_END_LEAD_MIN_MS = 400;
const SCROLL_END_LEAD_FRACTION = 0.15;
function scrollEndLeadMs(ms) {
  return Math.max(SCROLL_END_LEAD_MIN_MS, SCROLL_END_LEAD_FRACTION * ms);
}
/**
 * Scroll by `px` pixels spread over `ms` minus scrollEndLeadMs(ms), then hold the final position for the
 * rest of `ms`; just hold when px is 0. The motion runs as one in-page requestAnimationFrame loop that
 * sets scrollY from elapsed time (one page.evaluate awaiting the end), so evaluate latency never
 * stretches the scroll past `ms` or stalls frames. When the origin marker (MARKER_ID) is still on
 * screen, the loop removes it first and holds the start scrollY SCROLL_START_HOLD_MS before moving.
 * Once the motion ends a hold nudge (NUDGE_ID) repaints a corner pixel until the end marker. Returns
 * the page-measured ms from the first unmarked paint to the motion's first frame when this call
 * removed the marker, else null.
 */
async function scrollOver(page, px, ms) {
  if (!px) { await page.waitForTimeout(ms); return null; }
  const motionMs = Math.max(0, ms - scrollEndLeadMs(ms));
  const gap = await page.evaluate(({ px: dy, ms: dur, markerId, holdMs, nudgeId, nudgeMs, nudgeStyle }) => new Promise((resolve) => {
    const marker = document.getElementById(markerId);
    if (marker) marker.remove();
    let tUnmarked = null; // the first frame painted without the marker
    let held = 0; // unmarked frames painted at the start scrollY
    const y0 = window.scrollY;
    let t0 = null;
    const tick = (t) => {
      if (marker && tUnmarked === null) tUnmarked = t;
      if (t0 === null && (!marker || (held >= 2 && t - tUnmarked >= holdMs))) t0 = t;
      if (t0 === null) held += 1;
      const f = t0 === null ? 0 : dur > 0 ? Math.min(1, Math.max(0, (t - t0) / dur)) : 1;
      window.scrollTo(0, y0 + dy * f);
      if (t0 !== null && f >= 1) {
        if (!document.getElementById(nudgeId)) {
          const n = document.createElement('div');
          n.id = nudgeId;
          n.setAttribute('style', nudgeStyle);
          let k = 0;
          n.dataset.timer = String(setInterval(() => { k ^= 1; n.style.opacity = k ? '0.03' : '0.02'; }, nudgeMs));
          (document.body || document.documentElement).appendChild(n);
        }
        resolve(marker ? t0 - tUnmarked : null);
      } else requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }), { px, ms: motionMs, markerId: MARKER_ID, holdMs: SCROLL_START_HOLD_MS, nudgeId: NUDGE_ID, nudgeMs: NUDGE_MS, nudgeStyle: NUDGE_STYLE });
  if (ms > motionMs) await page.waitForTimeout(ms - motionMs);
  return typeof gap === 'number' && Number.isFinite(gap) && gap >= 0 ? gap : null;
}

function scrollPx(shot) {
  const s = shot.scroll;
  if (typeof s === 'number' && Number.isFinite(s)) return s;
  if (s && typeof s === 'object' && Number.isFinite(Number(s.y))) return Number(s.y);
  return 0;
}

/**
 * Paint a full-viewport overlay (`gradient`) as element `id` and hold it `holdMs`. Any running hold
 * nudge (NUDGE_ID) is removed first. With `keep` the overlay stays (a scroll removes it, see
 * scrollOver) and {gapMs: 0} is returned. Otherwise it is removed and two animation frames are waited so
 * the first unmarked frame is painted, plus `gapMs`; returns {gapMs} = ms measured in the page from the
 * first unmarked paint to the return. Null on any injection failure.
 */
async function paintMarker(page, { id, gradient, holdMs = MARKER_MS, gapMs = 0, keep = false }) {
  try {
    const ok = await page.evaluate(([mid, bg, ms, gap, nudgeId, keepIt]) => new Promise((resolve) => {
      const raf = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));
      const nudge = document.getElementById(nudgeId);
      if (nudge) { clearInterval(Number(nudge.dataset.timer)); nudge.remove(); }
      const d = document.createElement('div');
      d.id = mid;
      d.setAttribute('style', `position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:${bg}`);
      (document.body || document.documentElement).appendChild(d);
      raf(() => setTimeout(() => {
        if (keepIt) { resolve(0); return; }
        d.remove();
        requestAnimationFrame(() => {
          const t0 = performance.now(); // the first unmarked frame is being painted
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - t0), gap));
        });
      }, ms));
    }), [id, gradient, holdMs, gapMs, NUDGE_ID, keep]);
    return typeof ok === 'number' && Number.isFinite(ok) && ok >= 0 ? { gapMs: ok } : null;
  } catch { return null; }
}

/**
 * Paint the origin marker (left magenta, right green) right before the scripted motion. With `keep` (a
 * shot that starts with a scroll) it stays until scrollOver removes it; otherwise it is removed here,
 * plus MARKER_GAP_MS so the screencast emits the first unmarked frame before any motion. Returns {gapMs}
 * = ms measured in the page from the first unmarked paint to the motion start, or null on failure.
 */
function paintOriginMarker(page, keep = false) {
  return paintMarker(page, { id: MARKER_ID, gradient: ORIGIN_GRADIENT, gapMs: MARKER_GAP_MS, keep });
}

/**
 * Paint the end marker (colors reversed: left green, right magenta) right after the scripted motion and
 * its final hold; its first decoded frame marks the end of the kept span. Null on failure.
 */
function paintEndMarker(page) {
  return paintMarker(page, { id: END_MARKER_ID, gradient: END_GRADIENT });
}

/** showinfo `mean:[G B R]` (gbrp) of the marker's left half (magenta) and right half (green). */
function isMarkerLeft(g, b, r) { return g < 60 && b > 195 && r > 195; }
function isMarkerRight(g, b, r) { return g > 195 && b < 60 && r < 60; }
/** The end marker's left half (green) and right half (magenta): the origin colors reversed. */
function isEndLeft(g, b, r) { return isMarkerRight(g, b, r); }
function isEndRight(g, b, r) { return isMarkerLeft(g, b, r); }

/**
 * Both markers in one decode of the .webm (ffmpeg, no shell, bounded) to per-frame means of each half.
 * Returns {start, end, times} or {reason} (`times` = every decoded frame's pts, ascending): `start` = pts of the first frame after the last origin-marker frame
 * (left magenta AND right green; a solid page in either color is not a marker); `end` = pts of the first
 * end-marker frame (left green AND right magenta) after `start`, or null when none is seen. An
 * end-colored frame before the origin never counts. With no origin-marker frame the reason comes with
 * `end` = the first end-marker frame, or null.
 */
function findMarkers(run, webm) {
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
    const left = m[1] === 'L';
    halves[m[1]].set(m[2], {
      t: Number(m[2]),
      origin: left ? isMarkerLeft(g, b, rr) : isMarkerRight(g, b, rr),
      end: left ? isEndLeft(g, b, rr) : isEndRight(g, b, rr),
    });
  }
  const frames = [...halves.L.entries()].map(([k, l]) => {
    const rt = halves.R.get(k) || {};
    return { t: l.t, origin: l.origin && !!rt.origin, end: l.end && !!rt.end };
  });
  let last = -1;
  frames.forEach((f, i) => { if (f.origin) last = i; });
  if (last < 0) {
    const endFrame = frames.find((f) => f.end && Number.isFinite(f.t));
    return { reason: 'marker not found', end: endFrame ? endFrame.t : null };
  }
  const next = frames[last + 1];
  if (!next || !Number.isFinite(next.t)) return { reason: 'no frame after marker' };
  const endFrame = frames.slice(last + 1).find((f) => f.end && Number.isFinite(f.t) && f.t > next.t);
  return { start: next.t, end: endFrame ? endFrame.t : null, times: frames.map((f) => f.t).filter(Number.isFinite).sort((a, b) => a - b) };
}

/**
 * The retime factor that makes the kept span [firstS, endS) last exactly durationS, or null (no retime)
 * when there is no end, the span is no shorter than durationS and within one frame (1/fps) of it, or the
 * factor falls outside [STRETCH_MIN, STRETCH_MAX] (then the fixed -t durationS window is kept).
 * `firstS` = pts of the first kept frame (the retime counts from it). The span ends half a frame before
 * the end marker's first frame, so fps= rounding never keeps that frame; a span shorter than durationS
 * is always retimed, so a fixed window never reaches the end marker. `clickWaitS` (the page-measured time
 * spent inside a click shot's tryClick) is taken off the span, so the factor comes from the scroll motion only.
 */
function stretchFactor(firstS, endS, durationS, fps, clickWaitS = 0) {
  if (typeof endS !== 'number' || !Number.isFinite(endS)) return null;
  const wait = Number.isFinite(clickWaitS) && clickWaitS > 0 ? clickWaitS : 0;
  const spanS = endS - 0.5 / fps - firstS - wait;
  if (!(spanS > 0) || (spanS >= durationS && spanS - durationS <= 1 / fps)) return null;
  const f = durationS / spanS;
  return f >= STRETCH_MIN && f <= STRETCH_MAX ? f : null;
}

// Stall check (fb_mwfvgolj). Under CPU load the screencast drops frames: Playwright's recorder
// (playwright-core 1.60 lib/coreBundle.js:35715-35729, VideoRecorder._writeFrame) repeats the last frame
// until the next one arrives, so a dropout is a freeze followed by a position jump. It also places frames
// by frameSwapWallTime in arrival order (Date.now() when the screencast metadata has no timestamp,
// lib/coreBundle.js:36517-36524): a frame stamped earlier than the last overwrites _lastFrame with no
// repeat, so the next repeats show an older scroll position, a backward step (seen as 258 -> 178).
const STALL_FREEZE_S = 0.4; // a still run this long, then a jump, is a stall
const STALL_STILL_DIFF = 0.25; // mean |frame - previous| (8-bit luma) at or below this = no change
const STALL_JUMP_K = 5; // a jump = a frame diff this many times the clip's median moving diff...
const STALL_JUMP_MIN = 1; // ...and above this floor
const STALL_BACK_K = 2.5; // a backward step = two frames in a row each this many times the median (out and back)
const STALL_TIMEOUT_MS = 30000;

/**
 * Pure stall rule over per-frame diffs `frames` = [{t, diff}] (diff = mean absolute luma change from the
 * previous frame), only for t <= windowS. Returns a one-line reason or null. A still run of at least
 * STALL_FREEZE_S counts only when the next frame jumps (a static page region scrolled over stays small);
 * two jump frames in a row (out to an older position and back) are a backward step.
 */
function findStall(frames, windowS) {
  const fr = frames.filter((f) => Number.isFinite(f.t) && Number.isFinite(f.diff) && f.t <= windowS + 1e-6);
  const moving = fr.map((f) => f.diff).filter((d) => d > STALL_STILL_DIFF).sort((a, b) => a - b);
  const median = moving.length ? moving[Math.floor(moving.length / 2)] : 0;
  const big = (f, k) => !!f && f.diff > STALL_JUMP_MIN && f.diff > k * median;
  const jump = (f) => big(f, STALL_JUMP_K);
  let stillFrom = null;
  for (let i = 0; i < fr.length; i++) {
    const f = fr[i];
    if (f.diff <= STALL_STILL_DIFF) { if (stillFrom === null) stillFrom = i > 0 ? fr[i - 1].t : f.t; continue; }
    if (stillFrom !== null && f.t - stillFrom >= STALL_FREEZE_S && jump(f)) return `freeze ${(f.t - stillFrom).toFixed(2)} s then jump at ${f.t.toFixed(2)} s`;
    stillFrom = null;
    if (big(f, STALL_BACK_K) && big(fr[i + 1], STALL_BACK_K)) return `backward step at ${f.t.toFixed(2)} s`;
  }
  return null;
}

/** Per-frame luma diffs of `file` up to windowS (one bounded ffmpeg decode, no shell): {frames} or {reason}. */
function frameDiffs(run, file, windowS) {
  let r;
  try {
    r = run(['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-t', secs(windowS), '-i', file, '-an',
      '-vf', 'format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG', '-f', 'null', '-'],
      { timeout: STALL_TIMEOUT_MS }); // the spawn itself is bounded; a timeout fails open
  } catch (e) { return { reason: firstLine(e) }; }
  const fail = ffmpegFailure(r);
  if (fail) return { reason: fail };
  const frames = [];
  let t = null;
  for (const line of String(r.stderr || '').split(/\r?\n/)) {
    const pt = /pts_time:\s*(-?[\d.]+)/.exec(line);
    if (pt) { t = Number(pt[1]); continue; }
    const y = /lavfi\.signalstats\.YAVG=(-?[\d.]+)/.exec(line);
    if (y && t !== null) { frames.push({ t, diff: Number(y[1]) }); t = null; }
  }
  if (!frames.length) return { reason: 'no frame diffs' };
  return { frames };
}

/** {stalled: reason} when the kept clip stalls in [0, windowS]; {} when clean; {reason} when the check failed (fail open). */
function stallCheck(run, file, windowS) {
  const d = frameDiffs(run, file, windowS);
  if (d.reason) return { reason: d.reason };
  const stalled = findStall(d.frames, windowS);
  return stalled ? { stalled } : {};
}

/**
 * Default clip path: fresh recordVideo context, then ffmpeg to a budgeted MP4. {buf, focus} or {reason}.
 * Playwright starts a page's video when ctx.newPage() creates the page, before navigation and the
 * settle wait. Right after load + settle + selector scroll a short two-tone origin marker is painted
 * and removed (paintOriginMarker); right after the scripted motion and its final hold a reversed-color
 * end marker is painted and removed (paintEndMarker). One decode of the .webm finds both (findMarkers):
 * the clip starts at the first frame after the origin marker plus the page-measured gap (for a shot
 * that starts with a scroll, the scroll's own evaluate removes the marker, so the gap is only
 * SCROLL_START_HOLD_MS; see scrollOver), which is the start
 * of the scripted motion (or of the hold, for static and click-only shots), and the kept span ends at
 * the first end-marker frame. Page time and .webm pts drift apart under CPU load, so a span that is
 * shorter than durationS or longer by more than one frame is retimed to exactly durationS (stretchFactor,
 * clamped to [0.5, 2]; outside that, or with no end marker, the fixed -t durationS window is kept).
 * When the origin cannot be measured, the wall-clock time from right after newPage() to the motion
 * start is used instead (moved earlier when that window would reach a decoded end marker). The context is closed once (the close flushes the .webm). The transcoded
 * clip's length is then read with ffprobe, or ffmpeg's own output when no ffprobe is usable; one
 * shorter than durationS minus one frame is dropped as 'too-short'. CLIP_TAIL_MS is held after the
 * end marker and trimmed off by -t.
 */
async function recordClip({ newContext, url, shot, timeout, outDir, outFile, run, probe = defaultFfprobe, now = monoNow }) {
  const viewport = shotViewport(shot);
  const durationS = clipDuration(shot);
  const tmpDir = fs.mkdtempSync(path.join(outDir, '.clip-'));
  try {
    let webm;
    let focus;
    let leadInS = 0;
    let motionGapMs = null;
    let marked = null;
    let clicked = false;
    let info = { finalUrl: null, passwordField: false };
    let clickUrl = null;
    let clickWaitMs = 0;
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
        const firstPx = shot.click ? scrollPx(shot) / 2 : scrollPx(shot);
        marked = await paintOriginMarker(page, !!firstPx); // a scroll removes a kept marker itself
        leadInS = Math.max(0, (now() - recStart) / 1000); // wall-clock fallback origin: the motion start
        if (shot.click) {
          const half = (durationS * 1000) / 2;
          motionGapMs = await scrollOver(page, scrollPx(shot) / 2, half);
          const w = await measureClickWait(page, () => tryClick(page, shot.click, timeout));
          clicked = w.result;
          clickWaitMs = w.waitMs;
          await scrollOver(page, scrollPx(shot) / 2, half);
        } else {
          motionGapMs = await scrollOver(page, scrollPx(shot), durationS * 1000);
        }
        if (marked && motionGapMs !== null) marked = { gapMs: motionGapMs }; // marker removal -> motion, in the page
        await paintEndMarker(page); // the kept span ends where this marker starts; it also stops the hold nudge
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
    const found = marked ? findMarkers(run, webm) : { reason: 'marker not painted' };
    const fps0 = CLIP_STEPS[0].fps;
    let startS;
    if (found.reason) {
      // wall-clock fallback; a scroll that removed a kept origin marker moves it to the motion start
      startS = leadInS + (motionGapMs !== null ? motionGapMs / 1000 : 0);
      // never let the fixed window reach a decoded end marker
      if (typeof found.end === 'number' && Number.isFinite(found.end)) startS = Math.max(0, Math.min(startS, found.end - 0.5 / fps0 - durationS));
    } else {
      startS = found.start + Math.max(0, marked.gapMs - MARKER_TRIM_MARGIN_MS) / 1000;
    }
    // the input seek keeps frames from startS on; the retime counts from the first of them
    const firstS = found.reason ? startS : (found.times.find((t) => t >= startS - 1e-6) ?? startS);
    const stretch = found.reason ? null : stretchFactor(firstS, found.end, durationS, fps0, clickWaitMs / 1000);
    const trim = stretch === null ? { startS, durationS } : { startS, durationS, stretch };
    const out = transcodeToBudget(run, webm, outFile, viewport.width, CLIP_BUDGET, trim);
    if (!out.buf) return out;
    const len = clipLength(probe, run, outFile);
    const minS = durationS - 1 / out.fps;
    if (len.reason || len.seconds < minS) {
      try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
      return { reason: len.reason || 'too-short' };
    }
    let note = null;
    // click shots are excluded: their page-measured click wait (a still run, then the page change) is
    // not a screencast stall, and its position in output time moves with the retime.
    if (scrollPx(shot) && !shot.click) {
      const windowS = durationS - scrollEndLeadMs(durationS * 1000) / 1000;
      const chk = stallCheck(run, outFile, windowS);
      if (chk.stalled) {
        try { fs.rmSync(outFile, { force: true }); } catch { /* ignore */ }
        return { reason: 'stalled', detail: chk.stalled };
      }
      if (chk.reason) note = `stall-check-failed: ${flat(chk.reason)}`;
    }
    return { buf: out.buf, focus, durationS, clicked, ...info, ...(clickUrl ? { clickUrl } : {}), ...(note ? { note } : {}) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** performance.now() in the page, or null when the evaluate fails (never mixed with a Node clock). */
async function pageNow(page) {
  try {
    const t = await page.evaluate(() => performance.now());
    if (typeof t === 'number' && Number.isFinite(t)) return t;
  } catch { /* null */ }
  return null;
}

/** Runs `act` between two page-clock reads: { result, waitMs }; waitMs is 0 when either read fails. */
async function measureClickWait(page, act) {
  const c0 = await pageNow(page);
  const result = await act();
  const c1 = await pageNow(page);
  return { result, waitMs: c0 === null || c1 === null ? 0 : Math.max(0, c1 - c0) };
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
 * (a clip that comes out shorter than durationS minus one frame is dropped as 'too-short'; a scroll clip that
 * stalls (findStall) twice is dropped as 'stalled'; a failed stall check keeps the clip with a `note`).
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
      const rec = () => recordClip({ newContext, url, shot, timeout, outDir, outFile: file, run, probe: ffprobe || defaultFfprobe, now });
      let r = await rec();
      if (r.reason === 'stalled') r = await rec(); // a screencast stall under load: re-record once
      if (r.reason === 'stalled') r = { reason: `stalled: ${flat(r.detail || 'unknown')}` };
      if (!r.buf) { dropped.push({ index: i, kind, reason: r.reason }); continue; }
      const it = { file, kind, mime: 'video/mp4', bytes: r.buf.length, durationS: r.durationS, focus: r.focus, finalUrl: r.finalUrl, passwordField: r.passwordField };
      if (shot.click) it.clicked = r.clicked;
      if (r.clickUrl) it.clickUrl = r.clickUrl;
      if (r.note) it.note = r.note;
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

module.exports = { capture, findStall, stallCheck, measureClickWait, STALL_TIMEOUT_MS, RECORDING_PROFILE_DIR, MAX_SHOTS, MAX_SHOTS_CAP, CLIP_MAX_S, IMAGE_BUDGET, CLIP_BUDGET, QUALITY_STEPS, CLIP_STEPS, CLIP_TAIL_MS, MARKER_MS, resolveFfprobeBin, clipArgs, stretchFactor, parseFfmpegDuration, clipLength, transcodeToBudget };
