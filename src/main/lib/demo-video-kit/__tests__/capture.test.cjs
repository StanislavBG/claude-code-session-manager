'use strict';
import { describe, it, expect } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { capture: rawCapture, IMAGE_BUDGET, CLIP_BUDGET, CLIP_STEPS, CLIP_TAIL_MS, resolveFfprobeBin, parseFfmpegDuration, clipArgs, stretchFactor, findStall, stallCheck, measureClickWait, STALL_TIMEOUT_MS } = require('../capture.cjs');

// ffprobe fake: logs its args and prints `seconds` (default: long enough for any clip).
function fakeFfprobe(calls, seconds = '6.000') {
  return (args) => { calls.push(args); return { status: 0, stdout: `${seconds}\n`, stderr: '' }; };
}
// Every test gets a passing ffprobe unless it injects its own.
const capture = (o) => rawCapture({ ffprobe: fakeFfprobe([]), ...o });

function fakePw(log = {}) {
  const page = {
    setDefaultTimeout() {},
    async screenshot() { return Buffer.alloc(100); },
    async goto(u, o) { (log.gotos ||= []).push([u, o.timeout]); },
    locator() { return { first: () => ({ boundingBox: async () => ({ x: 1, y: 2, width: 30, height: 40 }), scrollIntoViewIfNeeded: async () => {} }) }; },
  };
  return { chromium: { launch: async () => ({ newPage: async () => page, close: async () => { log.closed = true; } }) } };
}
// Playwright fake with a recordVideo-capable newContext; close() flushes a fake .webm into recordVideo.dir.
// `clock.t` (ms) advances in newPage by `clock.newPageMs`, on goto by `clock.gotoMs`, on every
// waitForTimeout by its ms and on the origin-marker evaluate by `clock.markerMs`.
// An object arg {px, ms} is the in-page scroll (logged in log.scrolls, advances the clock by ms); an array
// arg is a marker: the origin marker is logged in log.markers, the end marker (id __sm_clip_end_marker) in
// log.endMarkers; both resolve `markerResult`, a number like the page.
function fakeRecPw(log = {}, { failContext = false, failMsg = 'boom', failMarker = false, markerResult = 0, clock = { t: 0 } } = {}) {
  const base = fakePw(log);
  const launch = base.chromium.launch;
  base.chromium.launch = async () => {
    const b = await launch();
    b.newContext = async (opts) => {
      if (failContext) throw new Error(failMsg);
      (log.contexts ||= []).push(opts);
      const webm = path.join(opts.recordVideo.dir, 'rec.webm');
      const page = {
        setDefaultTimeout() {},
        async goto(u) { (log.clipGotos ||= []).push(u); clock.t += clock.gotoMs || 0; },
        async waitForTimeout(ms) { (log.waits ||= []).push(ms); clock.t += ms; },
        async evaluate(_fn, arg) {
          if (arg && !Array.isArray(arg) && typeof arg === 'object') { (log.scrolls ||= []).push(arg); clock.t += arg.ms; return undefined; }
          if (arg[0] === '__sm_clip_end_marker') { (log.endMarkers ||= []).push(arg); if (failMarker) throw new Error('evaluate failed'); return markerResult; }
          (log.markers ||= []).push(arg); clock.t += clock.markerMs || 0;
          if (failMarker) throw new Error('evaluate failed');
          return markerResult;
        },
        locator() { return { first: () => ({ boundingBox: async () => null, scrollIntoViewIfNeeded: async () => {} }) }; },
        video: () => ({ path: async () => webm }),
      };
      return { newPage: async () => { clock.t += clock.newPageMs || 0; return page; }, close: async () => { if (!fs.existsSync(webm)) fs.writeFileSync(webm, 'webm'); log.ctxClosed = true; log.ctxCloses = (log.ctxCloses || 0) + 1; } };
    };
    return b;
  };
  return base;
}
// ffmpeg fake: `-version` probe succeeds; a transcode writes `sizeFor(args)` bytes to the last arg.
function fakeFfmpeg(calls, sizeFor) {
  return (args) => {
    calls.push(args);
    if (args.includes('-version')) return { status: 0, stderr: '' };
    if (args[args.length - 1] === '-') return { status: 0, stderr: '' }; // a null-muxer length read
    fs.writeFileSync(args[args.length - 1], Buffer.alloc(sizeFor(args)));
    return { status: 0, stderr: '' };
  };
}
const argOf = (args, flag) => args[args.indexOf(flag) + 1];
// Transcode calls only: not the -version probe, nor a null-muxer read (clip length or marker decode).
const transcodes = (calls) => calls.filter((a) => !a.includes('-version') && a[a.length - 1] !== '-');
// showinfo stderr for decoded .webm frames, one line per half (showinfo@L / showinfo@R). `marks[i]`: true = a
// two-tone origin-marker frame (left magenta, right green); 'end' = an end-marker frame (left green, right
// magenta); 'magenta' / 'green' = a solid page in that color.
const HALF = { white: '255 255 255', magenta: '0 254 255', green: '254 0 0' };
const showinfo = (marks, step = 0.04) => marks.flatMap((m, i) => {
  const [l, r] = m === true ? ['magenta', 'green'] : m === 'end' ? ['green', 'magenta'] : m ? [m, m] : ['white', 'white'];
  return [['L', l], ['R', r]].map(([side, c]) =>
    `[showinfo@${side} @ 0x1] n:${i} pts:${i} pts_time:${(i * step).toFixed(2)} duration:1 fmt:gbrp s:32x36 mean:[${HALF[c]}] stdev:[0.0 0.0 0.0]`);
}).join('\n');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));

describe('capture', () => {
  it('skips without a url', async () => {
    expect(await capture({ outDir: tmp(), loadPlaywright: () => fakePw() })).toEqual({ skipped: 'no-url' });
  });
  it('skips without playwright', async () => {
    expect(await capture({ url: 'http://x', outDir: tmp(), loadPlaywright: () => null })).toEqual({ skipped: 'no-playwright' });
  });
  it('steps quality down within 6 tries and records focus', async () => {
    const qs = [];
    const encode = async (_p, { quality }) => { qs.push(quality); return Buffer.alloc(quality > 40 ? IMAGE_BUDGET + 1 : 1000); };
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ selector: '#a' }], loadPlaywright: () => fakePw(log), encode, navTimeoutMs: 999999 });
    expect(qs).toEqual([80, 65, 52, 40]);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ kind: 'image', bytes: 1000, focus: { x: 1, y: 2, w: 30, h: 40 } });
    expect(log.gotos).toEqual([['http://x', 30000]]);
    expect(log.closed).toBe(true);
  });
  it('drops an image never fitting after 6 tries and oversized clips', async () => {
    let calls = 0;
    const encode = async (_p, { kind }) => { calls++; return Buffer.alloc((kind === 'image' ? IMAGE_BUDGET : CLIP_BUDGET) + 1); };
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{}, { kind: 'clip' }], loadPlaywright: () => fakePw(), encode });
    expect(r.items).toEqual([]);
    expect(calls).toBeLessThanOrEqual(6 + 6);
  });
  it('takes 24 shots when max is 24, clamps max 30 to 24, defaults to 6', async () => {
    const encode = async () => Buffer.alloc(10);
    const many = Array.from({ length: 40 }, () => ({}));
    const r24 = await capture({ url: 'http://x', outDir: tmp(), shots: many, max: 24, loadPlaywright: () => fakePw(), encode });
    expect(r24.items).toHaveLength(24);
    const r30 = await capture({ url: 'http://x', outDir: tmp(), shots: many, max: 30, loadPlaywright: () => fakePw(), encode });
    expect(r30.items).toHaveLength(24);
    const rDef = await capture({ url: 'http://x', outDir: tmp(), shots: many, loadPlaywright: () => fakePw(), encode });
    expect(rDef.items).toHaveLength(6);
  });
  it('accepts a 12 s clip and clamps 13 s to 12', async () => {
    const calls = [];
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 12 }, { kind: 'clip', durationS: 13 }], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg(calls, () => 10), ffprobe: fakeFfprobe([], '12.000') });
    expect(r.dropped).toEqual([]);
    expect(r.items.map((i) => i.durationS)).toEqual([12, 12]);
  });
  it('clicks a clip selector once after the settle; a missing selector keeps the clip with clicked:false', async () => {
    const clicks = [];
    const pw = fakeRecPw();
    const launch = pw.chromium.launch;
    pw.chromium.launch = async () => {
      const b = await launch();
      const nc = b.newContext;
      b.newContext = async (o) => {
        const ctx = await nc(o);
        const np = ctx.newPage;
        ctx.newPage = async () => {
          const p = await np();
          p.locator = (sel) => ({ first: () => ({
            boundingBox: async () => null, scrollIntoViewIfNeeded: async () => {}, isVisible: async () => false,
            click: async () => { if (sel === '#missing') throw new Error('no element'); clicks.push(sel); },
          }) });
          return p;
        };
        return ctx;
      };
      return b;
    };
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', click: '#go' }, { kind: 'clip', click: '#missing' }], loadPlaywright: () => pw, ffmpeg: fakeFfmpeg([], () => 10) });
    expect(clicks).toEqual(['#go']);
    expect(r.items).toHaveLength(2);
    expect(r.items[0].clicked).toBe(true);
    expect(r.items[1].clicked).toBe(false);
  });
  it('reports finalUrl and passwordField on every item', async () => {
    const pw = fakePw();
    const launch = pw.chromium.launch;
    pw.chromium.launch = async () => {
      const b = await launch();
      const p = await b.newPage();
      p.url = () => 'http://x/login';
      p.locator = (sel) => ({ first: () => ({ boundingBox: async () => null, scrollIntoViewIfNeeded: async () => {}, isVisible: async () => sel.includes('password') }) });
      return b;
    };
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{}], loadPlaywright: () => pw, encode: async () => Buffer.alloc(10) });
    expect(r.items[0]).toMatchObject({ finalUrl: 'http://x/login', passwordField: true });
    const r2 = await capture({ url: 'http://x', outDir: tmp(), shots: [{}], loadPlaywright: () => fakePw(), encode: async () => Buffer.alloc(10) });
    expect(r2.items[0].passwordField).toBe(false);
  });
  it('throws when the main page goto fails, and still closes the browser', async () => {
    const log = {};
    const pw = fakePw(log);
    const launch = pw.chromium.launch;
    pw.chromium.launch = async () => {
      const b = await launch();
      const p = await b.newPage();
      p.goto = async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); };
      return b;
    };
    await expect(capture({ url: 'http://x', outDir: tmp(), shots: [{}], loadPlaywright: () => pw, encode: async () => Buffer.alloc(10) })).rejects.toThrow('ERR_NAME_NOT_RESOLVED');
    expect(log.closed).toBe(true);
  });
  it('caps at 6 shots', async () => {
    const encode = async () => Buffer.alloc(10);
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: Array.from({ length: 10 }, () => ({})), max: 6, loadPlaywright: () => fakePw(), encode });
    expect(r.items).toHaveLength(6);
  });

  it('records a default clip with recordVideo and transcodes it to a budgeted H.264 MP4', async () => {
    const log = {};
    const calls = [];
    const outDir = tmp();
    const ffmpeg = fakeFfmpeg(calls, () => 5000);
    const r = await capture({ url: 'http://x', outDir, shots: [{ kind: 'clip', durationS: 3, scroll: 600, viewport: { width: 1000, height: 600 } }, {}], loadPlaywright: () => fakeRecPw(log), encode: undefined, ffmpeg });
    expect(r.dropped).toEqual([]);
    expect(r.items).toHaveLength(2);
    const clip = r.items[0];
    expect(clip).toMatchObject({ kind: 'clip', mime: 'video/mp4', bytes: 5000, durationS: 3, focus: { x: 250, y: 150, w: 500, h: 300 } });
    expect(clip.file.endsWith('shot-01.mp4')).toBe(true);
    expect(fs.statSync(clip.file).size).toBe(5000);
    expect(r.items[1]).toMatchObject({ kind: 'image', mime: 'image/jpeg' });
    expect(log.contexts[0].viewport).toEqual({ width: 1000, height: 600 });
    expect(log.contexts[0].recordVideo.size).toEqual({ width: 1000, height: 600 });
    expect(log.clipGotos).toEqual(['http://x']);
    expect(log.ctxClosed).toBe(true);
    expect(log.scrolls).toHaveLength(1); // one in-page scroll, no per-step round-trips
    expect(log.scrolls.reduce((a, b) => a + b.px, 0)).toBeCloseTo(600);
    expect(log.scrolls.reduce((a, b) => a + b.ms, 0)).toBeCloseTo(3000 - 450); // motion ends max(400 ms, 15%) early
    expect(log.waits.slice(1).reduce((a, b) => a + b, 0)).toBeCloseTo(450 + CLIP_TAIL_MS); // final-scrollY hold + trimmed tail
    const tx = transcodes(calls);
    expect(tx).toHaveLength(1);
    expect(log.markers).toHaveLength(1); // one origin marker per clip
    expect(log.endMarkers).toHaveLength(1); // and one end marker, after the motion and its hold
    expect(log.endMarkers[0][1]).toContain('#00ff00 50%,#ff00ff 50%'); // reversed colors
    expect(log.markers[0][5]).toBe(true); // a scroll shot keeps the origin marker for the scroll to remove
    expect(log.endMarkers[0][5]).toBe(false);
    const a = tx[0];
    expect(argOf(a, '-c:v')).toBe('libx264');
    expect(argOf(a, '-pix_fmt')).toBe('yuv420p');
    expect(argOf(a, '-movflags')).toBe('+faststart');
    expect(a).toContain('-an');
    expect(argOf(a, '-vf')).toBe('fps=25,scale=1000:-2:flags=lanczos'); // width capped at the viewport
    // the temp recordVideo dir is gone
    expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.clip-'))).toEqual([]);
  });
  it('clamps clip duration to 2-12 seconds', async () => {
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 60 }], loadPlaywright: () => fakeRecPw(log), ffmpeg: fakeFfmpeg([], () => 10), ffprobe: fakeFfprobe([], '13.000') });
    expect(r.items[0].durationS).toBe(12);
  });
  it('defaults a missing or non-number durationS to 4 s and clamps every value to 2-12 s', async () => {
    const shots = [undefined, null, '3', NaN, 1, 60, 3.5].map((d) => ({ kind: 'clip', durationS: d }));
    const calls = [];
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: shots.slice(0, 6), loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg(calls, () => 10), ffprobe: fakeFfprobe([], '13.000') });
    expect(r.items.map((i) => i.durationS)).toEqual([4, 4, 4, 4, 2, 12]);
    const r2 = await capture({ url: 'http://x', outDir: tmp(), shots: [shots[6]], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg(calls, () => 10) });
    expect(r2.items[0].durationS).toBe(3.5);
    const tx = transcodes(calls);
    expect(tx.map((a) => argOf(a, '-t'))).toEqual(['4.000', '4.000', '4.000', '4.000', '2.000', '12.000', '3.500']);
  });
  it('cuts the clip at the first decoded frame after the origin marker, with an input seek and -t durationS', async () => {
    const log = {};
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    // 0.00-0.36 s before the marker, marker frames at 0.40-0.64 s, first unmarked frame at 0.68 s
    const marks = Array.from({ length: 40 }, (_, i) => i >= 10 && i <= 16);
    const ffmpeg = (args) => {
      if (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')) { calls.push(args); return { status: 0, stderr: showinfo(marks) }; }
      return base(args);
    };
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(log), ffmpeg });
    expect(r.items[0].durationS).toBe(3);
    const dec = calls.find((x) => x[x.length - 1] === '-' && argOf(x, '-i').endsWith('.webm'));
    expect(argOf(dec, '-filter_complex')).toContain('showinfo@L');
    const a = transcodes(calls)[0];
    expect(argOf(a, '-ss')).toBe('0.680'); // the motion start, past every marker frame
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i')); // input seek, before -i
    expect(argOf(a, '-t')).toBe('3.000');
    expect(a.indexOf('-t')).toBeGreaterThan(a.indexOf('-i'));
    // the marker is painted after load + settle, right before the motion (no scroll before it)
    expect(log.markers).toHaveLength(1);
  });
  it('a page solid in either marker color after the marker does not move the origin', async () => {
    for (const solid of ['magenta', 'green']) {
      const calls = [];
      const base = fakeFfmpeg(calls, () => 10);
      const marks = Array.from({ length: 40 }, (_, i) => (i >= 10 && i <= 16 ? true : i >= 20 ? solid : false));
      const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
        ? { status: 0, stderr: showinfo(marks) } : base(args));
      await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(), ffmpeg });
      expect(argOf(transcodes(calls)[0], '-ss'), solid).toBe('0.680');
    }
  });
  it('trims by the gap the marker evaluate resolves (a number); a non-number resolve falls back', async () => {
    const marks = Array.from({ length: 40 }, (_, i) => (i >= 10 && i <= 16));
    const run = async (markerResult) => {
      const calls = [];
      const base = fakeFfmpeg(calls, () => 10);
      const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
        ? { status: 0, stderr: showinfo(marks) } : base(args));
      const clock = { t: 0 };
      await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw({}, { markerResult, clock }), ffmpeg, now: () => clock.t });
      return argOf(transcodes(calls)[0], '-ss');
    };
    expect(await run(0)).toBe('0.680');
    expect(await run(200)).toBe('0.840'); // + (200 - 40 ms trim margin)
    expect(await run(true)).toBe('0.500'); // dead `true` branch gone: settle-only wall-clock fallback
  });
  it('one decode finds both markers: cut at the origin end, retime the span to the end marker', async () => {
    // origin frames 0.40-0.64 s, first unmarked 0.68 s; end marker from frame 100 (4.00 s): span 3.30 s (to half a frame before it)
    const marks = Array.from({ length: 140 }, (_, i) => (i >= 10 && i <= 16 ? true : i >= 100 && i <= 105 ? 'end' : false));
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    let decodes = 0;
    const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? (decodes++, { status: 0, stderr: showinfo(marks) }) : base(args));
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(log), ffmpeg });
    expect(r.items[0].durationS).toBe(3);
    expect(decodes).toBe(1);
    const a = transcodes(calls)[0];
    expect(argOf(a, '-ss')).toBe('0.680');
    expect(argOf(a, '-t')).toBe('3.000'); // exact output length kept
    const f = Number(/^setpts=\(PTS-STARTPTS\)\*([\d.]+),fps=25,/.exec(argOf(a, '-vf'))[1]);
    expect(f).toBeCloseTo(3 / 3.30, 5);
    expect(stretchFactor(0.68, 4.0, 3, 25)).toBeCloseTo(3 / 3.30, 9);
  });
  it('an origin marker with no end marker, or a span within one frame, keeps today\'s args (no stretch)', async () => {
    for (const endAt of [null, 93]) { // 93 * 0.04 = 3.72 s: span 3.02 s, longer than 3 s by under 1/25 s
      const marks = Array.from({ length: 140 }, (_, i) => (i >= 10 && i <= 16 ? true : endAt !== null && i >= endAt && i <= endAt + 5 ? 'end' : false));
      const calls = [];
      const base = fakeFfmpeg(calls, () => 10);
      const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
        ? { status: 0, stderr: showinfo(marks) } : base(args));
      await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(), ffmpeg });
      const a = transcodes(calls)[0];
      expect(argOf(a, '-ss'), String(endAt)).toBe('0.680');
      expect(argOf(a, '-vf'), String(endAt)).toBe('fps=25,scale=1280:-2:flags=lanczos');
      expect(argOf(a, '-t'), String(endAt)).toBe('3.000');
    }
  });
  it('a stretch outside [0.5, 2] falls back to the fixed -t window', async () => {
    expect(stretchFactor(0.68, 0.68 + 1.4, 3, 25)).toBeNull(); // factor 2.14
    expect(stretchFactor(0.68, 0.68 + 6.2, 3, 25)).toBeNull(); // factor 0.48
    expect(stretchFactor(0.68, 0.5, 3, 25)).toBeNull(); // end before start
    expect(stretchFactor(0.68, 0.68 + 1.52, 3, 25)).toBe(2);
    expect(stretchFactor(0.68, 0.68 + 6.02, 3, 25)).toBe(0.5);
    expect(stretchFactor(0.68, 0.68 + 3.02, 3, 25)).toBeNull(); // span 3.00 s
    expect(stretchFactor(0.68, 0.68 + 3.0, 3, 25)).toBeCloseTo(3 / 2.98, 9); // shorter by under a frame: still retimed
    // end marker at 1.40 s: span 0.72 s, factor > 2
    const marks = Array.from({ length: 140 }, (_, i) => (i >= 10 && i <= 16 ? true : i >= 35 && i <= 40 ? 'end' : false));
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? { status: 0, stderr: showinfo(marks) } : base(args));
    await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(), ffmpeg });
    const a = transcodes(calls)[0];
    expect(argOf(a, '-vf')).toBe('fps=25,scale=1280:-2:flags=lanczos');
    expect(argOf(a, '-t')).toBe('3.000');
  });
  it('an end-marker-colored frame before the origin marker is not the end', async () => {
    // end colors at 0.00-0.12 s (before the origin), origin 0.40-0.64 s, real end from 4.00 s
    const marks = Array.from({ length: 140 }, (_, i) => (i <= 3 ? 'end' : i >= 10 && i <= 16 ? true : i >= 100 && i <= 105 ? 'end' : false));
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? { status: 0, stderr: showinfo(marks) } : base(args));
    await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(), ffmpeg });
    const a = transcodes(calls)[0];
    expect(argOf(a, '-ss')).toBe('0.680');
    expect(Number(/^setpts=\(PTS-STARTPTS\)\*([\d.]+),/.exec(argOf(a, '-vf'))[1])).toBeCloseTo(3 / 3.30, 5);
    // and with only the early end colors, there is no end: no stretch
    const calls2 = [];
    const base2 = fakeFfmpeg(calls2, () => 10);
    const marks2 = marks.map((m, i) => (i >= 100 ? false : m));
    const ffmpeg2 = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? { status: 0, stderr: showinfo(marks2) } : base2(args));
    await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3, scroll: 600 }], loadPlaywright: () => fakeRecPw(), ffmpeg: ffmpeg2 });
    expect(argOf(transcodes(calls2)[0], '-vf')).toBe('fps=25,scale=1280:-2:flags=lanczos');
  });
  it('clipArgs adds setpts before fps= only when a stretch is given', () => {
    const base = { width: 1280, fps: 25, crf: 28, startS: 0.68, durationS: 3 };
    expect(clipArgs('in.webm', 'out.mp4', base)).toEqual(['-hide_banner', '-nostats', '-loglevel', 'error', '-y', '-ss', '0.680', '-i', 'in.webm', '-t', '3.000', '-an',
      '-vf', 'fps=25,scale=1280:-2:flags=lanczos', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'out.mp4']);
    expect(argOf(clipArgs('in.webm', 'out.mp4', { ...base, stretch: 1.25 }), '-vf')).toBe('setpts=(PTS-STARTPTS)*1.25,fps=25,scale=1280:-2:flags=lanczos');
  });
  it('a click-only clip starts at the marker end too, and the click still lands halfway', async () => {
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? { status: 0, stderr: showinfo([false, true, true, false, false]) } : base(args));
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 4, click: '#go' }], loadPlaywright: () => fakeRecPw(log), ffmpeg });
    expect(r.items[0]).toMatchObject({ durationS: 4 });
    expect(argOf(transcodes(calls)[0], '-ss')).toBe('0.120');
    expect(log.waits.slice(1, 3)).toEqual([2000, 2000]); // half the clip, click, half the clip
    expect(log.markers[0][5]).toBe(false); // no scroll: the marker removes itself
  });
  it('falls back to the wall-clock lead-in from right after newPage() to the motion start when the origin cannot be measured', async () => {
    const cases = [
      { name: 'marker not found', ffmpeg: null, opts: {} },
      { name: 'decode error', ffmpeg: (args) => ({ status: 1, stderr: 'bad webm' }), opts: {} },
      { name: 'decode timeout', ffmpeg: () => ({ error: new Error('spawnSync ffmpeg ETIMEDOUT') }), opts: {} },
      { name: 'decode throws', ffmpeg: () => { throw new Error('boom'); }, opts: {} },
      { name: 'injection failure', ffmpeg: null, opts: { failMarker: true } },
    ];
    for (const c of cases) {
      const clock = { t: 0, newPageMs: 900, gotoMs: 1200, markerMs: 400 };
      const calls = [];
      const base = fakeFfmpeg(calls, () => 10);
      const ffmpeg = c.ffmpeg
        ? (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm') ? c.ffmpeg(args) : base(args))
        : base;
      const r = await capture({
        url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }],
        loadPlaywright: () => fakeRecPw({}, { clock, ...c.opts }), ffmpeg, now: () => clock.t,
      });
      expect(r.dropped, c.name).toEqual([]);
      expect(r.items[0].durationS, c.name).toBe(3);
      // goto 1200 + settle 500 + marker 400 ms; the 900 ms creating the page precedes its video
      expect(argOf(transcodes(calls)[0], '-ss'), c.name).toBe('2.100');
    }
    // with no origin frame but a decoded end marker, the fixed window stops half a frame before it
    {
      const clock = { t: 0, newPageMs: 900, gotoMs: 1200, markerMs: 400 };
      const calls = [];
      const base = fakeFfmpeg(calls, () => 10);
      const marks = Array.from({ length: 140 }, (_, i) => (i >= 100 && i <= 105 ? 'end' : false)); // end at 4.00 s
      const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm') ? { status: 0, stderr: showinfo(marks) } : base(args));
      await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw({}, { clock }), ffmpeg, now: () => clock.t });
      expect(argOf(transcodes(calls)[0], '-ss')).toBe('0.980'); // min(2.100, 4.00 - 0.02 - 3)
      expect(argOf(transcodes(calls)[0], '-vf')).toBe('fps=25,scale=1280:-2:flags=lanczos');
    }
    // the too-short rule still applies on the fallback path
    const r2 = await rawCapture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw({}, { failMarker: true }), ffmpeg: fakeFfmpeg([], () => 10), ffprobe: fakeFfprobe([], '2.500') });
    expect(r2.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'too-short' }]);
  });
  it('drops a clip that comes out shorter than durationS minus one frame as too-short, keeping image shots', async () => {
    const probes = [];
    const outDir = tmp();
    const r = await rawCapture({
      url: 'http://x', outDir, shots: [{ kind: 'clip', durationS: 3 }, {}],
      loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg([], () => 10), ffprobe: fakeFfprobe(probes, '2.767'),
    });
    expect(r.items.map((i) => i.kind)).toEqual(['image']);
    expect(r.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'too-short' }]);
    expect(probes).toHaveLength(1);
    expect(probes[0][probes[0].length - 1]).toBe(path.join(outDir, 'shot-01.mp4'));
    expect(probes[0]).toContain('format=duration');
    expect(fs.existsSync(path.join(outDir, 'shot-01.mp4'))).toBe(false);
  });
  it('keeps an exact-length clip and one within a frame of durationS', async () => {
    for (const secs of ['3.000', '2.970']) { // 25 fps: one frame = 0.04 s
      const r = await rawCapture({
        url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }],
        loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg([], () => 10), ffprobe: fakeFfprobe([], secs),
      });
      expect(r.dropped).toEqual([]);
      expect(r.items[0]).toMatchObject({ kind: 'clip', durationS: 3 });
    }
  });
  it('drops a clip as probe-failed only when neither ffprobe nor ffmpeg yields a length', async () => {
    const ffprobe = () => ({ error: new Error('spawn ffprobe ENOENT') });
    const calls = [];
    const r = await rawCapture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg(calls, () => 10), ffprobe });
    expect(r.items).toEqual([]);
    expect(r.dropped[0].reason).toMatch(/^probe-failed: spawn ffprobe ENOENT/);
    expect(r.dropped[0].reason).toMatch(/ffmpeg: no duration/);
    expect(calls.some((a) => a[a.length - 1] === '-' && argOf(a, '-f') === 'null')).toBe(true);
  });
  it("falls back to ffmpeg's own duration output when no ffprobe is usable", async () => {
    const ffprobe = () => ({ error: new Error('spawn ffprobe ENOENT') });
    const outDir = tmp();
    const reads = [];
    const ffmpeg = (args) => {
      if (args.includes('-version')) return { status: 0, stderr: '' };
      if (args[args.length - 1] === '-') {
        if (argOf(args, '-i').endsWith('.mp4')) reads.push(args);
        return { status: 0, stderr: '  Duration: 00:00:03.00, start: 0.000000, bitrate: 10 kb/s\nframe=   45 fps=0.0 q=-0.0 size=N/A time=00:00:01.50 bitrate=N/A\rframe=   89 fps=0.0 q=-0.0 Lsize=N/A time=00:00:02.967 bitrate=N/A speed= 50x\n' };
      }
      fs.writeFileSync(args[args.length - 1], Buffer.alloc(10));
      return { status: 0, stderr: '' };
    };
    const r = await rawCapture({ url: 'http://x', outDir, shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw(), ffmpeg, ffprobe });
    expect(r.dropped).toEqual([]);
    expect(r.items[0]).toMatchObject({ kind: 'clip', durationS: 3 });
    expect(reads).toHaveLength(1);
    expect(argOf(reads[0], '-i')).toBe(path.join(outDir, 'shot-01.mp4'));
    expect(argOf(reads[0], '-f')).toBe('null');
    // the too-short rule still applies to the fallback's length
    const short = (args) => (args[args.length - 1] === '-' ? { status: 0, stderr: 'Duration: 00:00:03.00\ntime=00:00:02.500 bitrate=N/A\n' } : ffmpeg(args));
    const r2 = await rawCapture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw(), ffmpeg: short, ffprobe });
    expect(r2.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'too-short' }]);
  });
  it('reads the final time= line, else the Duration: line, from ffmpeg output', () => {
    expect(parseFfmpegDuration('Duration: 00:00:04.00, start\ntime=00:00:01.00\rtime=00:00:03.967 bitrate')).toBeCloseTo(3.967);
    expect(parseFfmpegDuration('Duration: 00:01:02.50, start: 0')).toBeCloseTo(62.5);
    expect(parseFfmpegDuration('time=N/A Duration: N/A')).toBeNull();
    expect(parseFfmpegDuration('')).toBeNull();
  });
  it('looks for ffprobe beside SM_FFMPEG when SM_FFPROBE is unset', () => {
    const dir = tmp();
    const ff = path.join(dir, 'ffmpeg');
    const fp = path.join(dir, 'ffprobe');
    fs.writeFileSync(ff, ''); fs.writeFileSync(fp, '');
    expect(resolveFfprobeBin({ SM_FFMPEG: ff })).toBe(fp);
    expect(resolveFfprobeBin({ SM_FFMPEG: ff, SM_FFPROBE: '/opt/x/ffprobe' })).toBe('/opt/x/ffprobe');
    expect(resolveFfprobeBin({ SM_FFMPEG: path.join(tmp(), 'ffmpeg') })).toBe('ffprobe'); // none beside it
    expect(resolveFfprobeBin({})).toBe('ffprobe');
    const exe = tmp();
    fs.writeFileSync(path.join(exe, 'ffmpeg-7.exe'), ''); fs.writeFileSync(path.join(exe, 'ffprobe-7.exe'), '');
    expect(resolveFfprobeBin({ SM_FFMPEG: path.join(exe, 'ffmpeg-7.exe') })).toBe(path.join(exe, 'ffprobe-7.exe'));
  });
  it.skipIf(process.platform === 'win32')('runs the ffprobe found beside SM_FFMPEG for the clip length', async () => {
    const dir = tmp();
    const ff = path.join(dir, 'ffmpeg');
    const fp = path.join(dir, 'ffprobe');
    fs.writeFileSync(ff, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(fp, '#!/bin/sh\necho 2.000\n', { mode: 0o755 });
    const saved = { SM_FFMPEG: process.env.SM_FFMPEG, SM_FFPROBE: process.env.SM_FFPROBE };
    process.env.SM_FFMPEG = ff;
    delete process.env.SM_FFPROBE;
    try {
      // the sibling ffprobe says 2.0 s, so a 3 s clip is too-short (proving that ffprobe ran)
      const r = await rawCapture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg([], () => 10) });
      expect(r.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'too-short' }]);
      fs.writeFileSync(fp, '#!/bin/sh\necho 3.000\n', { mode: 0o755 });
      const r2 = await rawCapture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip', durationS: 3 }], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg([], () => 10) });
      expect(r2.dropped).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  it('closes the recording context exactly once', async () => {
    const log = {};
    await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }], loadPlaywright: () => fakeRecPw(log), ffmpeg: fakeFfmpeg([], () => 10) });
    expect(log.ctxCloses).toBe(1);
  });
  it('steps width, fps and quality down until the clip fits the budget', async () => {
    const calls = [];
    const ffmpeg = fakeFfmpeg(calls, (args) => (Number(argOf(args, '-crf')) >= 37 ? CLIP_BUDGET : CLIP_BUDGET + 1));
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }], loadPlaywright: () => fakeRecPw(), ffmpeg });
    expect(r.items).toHaveLength(1);
    expect(r.items[0].bytes).toBe(CLIP_BUDGET);
    const vf = transcodes(calls).map((a) => [argOf(a, '-vf'), argOf(a, '-crf')]);
    expect(vf).toEqual(CLIP_STEPS.slice(0, 4).map((s) => [`fps=${s.fps},scale=${s.width}:-2:flags=lanczos`, String(s.crf)]));
  });
  it('drops a clip that never fits, keeping image shots', async () => {
    const calls = [];
    const outDir = tmp();
    const r = await capture({ url: 'http://x', outDir, shots: [{}, { kind: 'clip' }], loadPlaywright: () => fakeRecPw(), ffmpeg: fakeFfmpeg(calls, () => CLIP_BUDGET + 1) });
    expect(r.items.map((i) => i.kind)).toEqual(['image']);
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toMatchObject({ index: 1, kind: 'clip' });
    expect(r.dropped[0].reason).toMatch(/^over-budget/);
    expect(transcodes(calls)).toHaveLength(CLIP_STEPS.length);
    expect(fs.existsSync(path.join(outDir, 'shot-02.mp4'))).toBe(false);
  });
  it('drops clips with no-ffmpeg when ffmpeg is missing, keeping image shots', async () => {
    const log = {};
    const ffmpeg = () => ({ error: Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }) });
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }, {}, { kind: 'clip' }], loadPlaywright: () => fakeRecPw(log), ffmpeg });
    expect(r.items.map((i) => i.kind)).toEqual(['image']);
    expect(r.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'no-ffmpeg' }, { index: 2, kind: 'clip', reason: 'no-ffmpeg' }]);
    expect(log.contexts).toBeUndefined(); // nothing recorded without ffmpeg
  });
  it('drops a clip whose recordVideo fails, keeping image shots', async () => {
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }, {}], loadPlaywright: () => fakeRecPw({}, { failContext: true }), ffmpeg: fakeFfmpeg([], () => 10) });
    expect(r.items.map((i) => i.kind)).toEqual(['image']);
    expect(r.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'record-failed: boom' }]);
  });
  it('record-failed keeps only the first line of a multi-line Call log message', async () => {
    const failMsg = 'browserContext.newPage: Target closed\nCall log:\n  - navigating to "http://x"';
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }, {}], loadPlaywright: () => fakeRecPw({}, { failContext: true, failMsg }), ffmpeg: fakeFfmpeg([], () => 10) });
    expect(r.dropped).toEqual([{ index: 0, kind: 'clip', reason: 'record-failed: browserContext.newPage: Target closed' }]);
  });
  it('drops a clip whose transcode fails', async () => {
    const ffmpeg = (args) => (args.includes('-version') ? { status: 0 } : { status: 1, stderr: 'bad input' });
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ kind: 'clip' }], loadPlaywright: () => fakeRecPw(), ffmpeg });
    expect(r.items).toEqual([]);
    expect(r.dropped[0].reason).toMatch(/^transcode-failed: exit 1: bad input/);
  });
});

// Stall-check runner shape: the ffmpeg runner gets a null-muxer decode of the transcoded .mp4 whose -vf
// contains 'tblend'; it answers stderr lines `pts_time:<t>` then `lavfi.signalstats.YAVG=<diff>` per frame.
const diffLog = (diffs, step = 0.04) => diffs.map((d, i) => `[Parsed_metadata_3 @ 0x1] frame:${i} pts:${i + 1} pts_time:${((i + 1) * step).toFixed(2)}\n[Parsed_metadata_3 @ 0x1] lavfi.signalstats.YAVG=${d}`).join('\n');
const isDiffRun = (args) => args[args.length - 1] === '-' && String(argOf(args, '-vf') || '').includes('tblend');
const SMOOTH = Array(60).fill(2);
const FROZEN = [...Array(20).fill(2), ...Array(16).fill(0), 40, ...Array(20).fill(2)]; // freeze 0.64 s then a jump
const STATIC = [...Array(20).fill(2), ...Array(16).fill(0), 2, ...Array(20).fill(2)]; // a static region: no jump
function stallFfmpeg(answers, decodes = []) {
  const base = fakeFfmpeg([], () => 10);
  let n = 0;
  return (args) => {
    if (isDiffRun(args)) { decodes.push(args); const a = answers[Math.min(n++, answers.length - 1)]; return typeof a === 'function' ? a() : { status: 0, stderr: diffLog(a) }; }
    return base(args);
  };
}
describe('stall check (fb_mwfvgolj)', () => {
  const shot = { kind: 'clip', durationS: 3, scroll: 600 };
  it('passes a smooth scroll clip, bounded to the window before the end hold', async () => {
    const decodes = [];
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [shot], loadPlaywright: () => fakeRecPw(), ffmpeg: stallFfmpeg([SMOOTH], decodes) });
    expect(r.dropped).toEqual([]);
    expect(r.items[0].note).toBeUndefined();
    expect(decodes).toHaveLength(1);
    expect(argOf(decodes[0], '-t')).toBe('2.550'); // 3 s minus max(400, 0.15 * 3000) ms
  });
  it('re-records once on a stall and keeps the clean retry', async () => {
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [shot], loadPlaywright: () => fakeRecPw(log), ffmpeg: stallFfmpeg([FROZEN, SMOOTH]) });
    expect(r.dropped).toEqual([]);
    expect(r.items).toHaveLength(1);
    expect(log.contexts).toHaveLength(2);
  });
  it("drops a clip that stalls twice as 'stalled'", async () => {
    const log = {};
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [shot, { kind: 'image' }], loadPlaywright: () => fakeRecPw(log), ffmpeg: stallFfmpeg([FROZEN]) });
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toMatchObject({ index: 0, kind: 'clip' });
    expect(r.dropped[0].reason).toMatch(/^stalled: freeze [\d.]+ s then jump at [\d.]+ s$/);
    expect(r.items).toHaveLength(1);
    expect(log.contexts).toHaveLength(2);
  });
  it('a freeze over a static page region with no jump passes', async () => {
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [shot], loadPlaywright: () => fakeRecPw(), ffmpeg: stallFfmpeg([STATIC]) });
    expect(r.dropped).toEqual([]);
    expect(findStall(STATIC.map((d, i) => ({ t: (i + 1) * 0.04, diff: d })), 3)).toBeNull();
  });
  it('a detector failure or timeout fails open: the clip is kept with a note', async () => {
    for (const fail of [() => ({ status: 1, stderr: 'boom' }), () => ({ error: new Error('spawnSync ffmpeg ETIMEDOUT') })]) {
      const r = await capture({ url: 'http://x', outDir: tmp(), shots: [shot], loadPlaywright: () => fakeRecPw(), ffmpeg: stallFfmpeg([fail]) });
      expect(r.dropped).toEqual([]);
      expect(r.items[0].note).toMatch(/^stall-check-failed: /);
      expect(r.items[0].note).not.toMatch(/[\r\n]/);
    }
  });
  it('a click shot with a 1.0 s wait then a page change is kept (the click wait is never judged)', async () => {
    const WAIT = [...Array(20).fill(2), ...Array(25).fill(0), 40, ...Array(20).fill(2)]; // 1.0 s wait, then the page changes
    const decodes = [];
    const r = await capture({ url: 'http://x', outDir: tmp(), shots: [{ ...shot, click: '#go' }], loadPlaywright: () => fakeRecPw(), ffmpeg: stallFfmpeg([WAIT], decodes) });
    expect(r.dropped).toEqual([]);
    expect(r.items).toHaveLength(1);
    expect(decodes).toHaveLength(0);
  });
  it('the stall decode passes STALL_TIMEOUT_MS to the runner; a timeout fails open', () => {
    const seen = [];
    const r = stallCheck((args, opts) => { seen.push(opts); return { error: new Error('spawnSync ffmpeg ETIMEDOUT') }; }, '/x.mp4', 3);
    expect(seen).toEqual([{ timeout: STALL_TIMEOUT_MS }]);
    expect(r.stalled).toBeUndefined();
    expect(r.reason).toMatch(/ETIMEDOUT/);
  });
  it('clickWaitMs uses page clocks only: 0 when either page evaluate fails', async () => {
    const pg = (vals) => ({ evaluate: async () => { const v = vals.shift(); if (v instanceof Error) throw v; return v; } });
    expect(await measureClickWait(pg([100, 1100]), async () => true)).toEqual({ result: true, waitMs: 1000 });
    expect(await measureClickWait(pg([new Error('x'), 1100]), async () => true)).toEqual({ result: true, waitMs: 0 });
    expect(await measureClickWait(pg([100, new Error('x')]), async () => false)).toEqual({ result: false, waitMs: 0 });
  });
  it('a freeze inside the end hold is not checked', () => {
    const f = [...Array(64).fill(2), ...Array(10).fill(0), 40].map((d, i) => ({ t: (i + 1) * 0.04, diff: d }));
    expect(findStall(f, 2.55)).toBeNull();
    expect(findStall(f, 3)).toMatch(/^freeze/);
  });
  it('treats a backward step (the 258 -> 178 -> forward fixture) as a stall', () => {
    // recorded scrollY fixture: steady 28 px/frame, then one stale (older) frame and back on track
    const ys = [0, 28, 56, 84, 112, 140, 168, 196, 224, 258, 178, 286, 314, 342, 370, 398];
    const f = ys.slice(1).map((y, i) => ({ t: (i + 1) * 0.04, diff: Math.abs(y - ys[i]) / 10 }));
    expect(findStall(f, 3)).toMatch(/^backward step/);
    // a single forward drop of a few frames is not a backward step
    const ys2 = [0, 28, 56, 84, 112, 196, 224, 252, 280];
    expect(findStall(ys2.slice(1).map((y, i) => ({ t: (i + 1) * 0.04, diff: Math.abs(y - ys2[i]) / 10 })), 3)).toBeNull();
  });
});

describe('click span (fb_mwfvgolj)', () => {
  // origin frames 0.40-0.66 s (step 0.02), first unmarked 0.68 s; fps0 = 25 so the span ends 0.02 s before the end marker
  const marks = (endIdx) => Array.from({ length: 340 }, (_, i) => (i >= 20 && i <= 33 ? true : i >= endIdx && i <= endIdx + 5 ? 'end' : false));
  async function factor(shot, endIdx, clickMs) {
    const calls = [];
    const base = fakeFfmpeg(calls, () => 10);
    const ffmpeg = (args) => (args[args.length - 1] === '-' && argOf(args, '-i').endsWith('.webm')
      ? { status: 0, stderr: showinfo(marks(endIdx), 0.02) } : base(args));
    const clock = { t: 0 };
    const pw = fakeRecPw({}, { clock });
    const launch = pw.chromium.launch;
    pw.chromium.launch = async () => {
      const b = await launch();
      const nc = b.newContext;
      b.newContext = async (o) => {
        const ctx = await nc(o);
        const np = ctx.newPage;
        ctx.newPage = async () => {
          const p = await np();
          const ev = p.evaluate;
          p.evaluate = async (fn, arg) => (arg === undefined ? clock.t : ev(fn, arg)); // performance.now() in the page
          p.locator = () => ({ first: () => ({ boundingBox: async () => null, scrollIntoViewIfNeeded: async () => {}, isVisible: async () => false,
            click: async () => { clock.t += clickMs; } }) });
          return p;
        };
        return ctx;
      };
      return b;
    };
    await capture({ url: 'http://x', outDir: tmp(), shots: [shot], loadPlaywright: () => pw, ffmpeg });
    const a = transcodes(calls)[0];
    expect(argOf(a, '-ss')).toBe('0.680');
    return Number(/^setpts=\(PTS-STARTPTS\)\*([\d.]+),/.exec(argOf(a, '-vf'))[1]);
  }
  it('retimes a click shot from the scroll motion only (the click wait is off the span)', async () => {
    // click shot: end marker at 5.80 s -> span 5.10 s, of which 1.5 s is the click wait
    const spanS = 5.80 - 0.02 - 0.68;
    const withClick = await factor({ kind: 'clip', durationS: 4, scroll: 600, click: '#go' }, 290, 1500);
    expect(withClick).toBeCloseTo(4 / (spanS - 1.5), 5);
    // the same 3.60 s of motion with no click: end marker 1.5 s earlier
    const noClick = await factor({ kind: 'clip', durationS: 4, scroll: 600 }, 215, 0);
    expect(withClick).toBeCloseTo(noClick, 5);
  });
});
