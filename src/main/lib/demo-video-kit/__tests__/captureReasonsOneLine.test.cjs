'use strict';
// fb_mwfvgolj: probe-failed / transcode-failed reasons are one line, keeping ffmpeg's real (last) error line.
import { test, expect } from 'vitest';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { clipLength, transcodeToBudget, stallCheck } = require('../capture.cjs');

const noise = Array.from({ length: 20 }, (_, i) => `  libav noise line ${i} ${'x'.repeat(30)}`).join('\n');
const stderr = (last) => `${noise}\r\n${last}\n\n`;
const oneLine = (s) => expect(s).not.toMatch(/[\r\n]/);

test('probe-failed reason is one line with the last ffprobe and ffmpeg error lines', () => {
  const probe = () => ({ status: 1, stdout: '', stderr: stderr('PROBE: Invalid data found') });
  const run = () => ({ status: 1, stdout: '', stderr: stderr('FFMPEG: moov atom not found') });
  const { reason } = clipLength(probe, run, '/x.webm');
  oneLine(reason);
  expect(reason).toMatch(/^probe-failed: exit 1: PROBE: Invalid data found; ffmpeg: exit 1: FFMPEG: moov atom not found \(no duration\)$/);
});

test('thrown multi-line errors are flattened in both parts', () => {
  const probe = () => { throw new Error('spawn ffprobe boom\nstack junk\nmore'); };
  const run = () => ({ error: new Error('ffmpeg ENOENT\r\nCall log:\n  - x') });
  const { reason } = clipLength(probe, run, '/x.webm');
  oneLine(reason);
  expect(reason).toContain('probe-failed: spawn ffprobe boom');
  expect(reason).toContain('; ffmpeg: ffmpeg ENOENT');
});

test('transcode-failed keeps the last stderr line; empty stderr gives exit N', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
  const out = path.join(dir, 'o.mp4');
  let r = transcodeToBudget(() => ({ status: 1, stderr: stderr('Error: libx264 not found') }), '/in', out, 1280, 1e9, { startS: 0, durationS: 3 });
  oneLine(r.reason);
  expect(r.reason).toBe('transcode-failed: exit 1: Error: libx264 not found');
  r = transcodeToBudget(() => ({ status: 1, stderr: ' \n\r\n ' }), '/in', out, 1280, 1e9, { startS: 0, durationS: 3 });
  expect(r.reason).toBe('transcode-failed: exit 1');
  r = transcodeToBudget(() => { throw new Error('a\nb'); }, '/in', out, 1280, 1e9, { startS: 0, durationS: 3 });
  expect(r.reason).toBe('transcode-failed: a');
});

test("a stall reason is one line and the clip's drop reason is 'stalled: <detail>'", () => {
  const log = [2, 2, 2, ...Array(15).fill(0), 40, 2].map((d, i) => `pts_time:${((i + 1) * 0.04).toFixed(2)}\r\nlavfi.signalstats.YAVG=${d}`).join('\n');
  const r = stallCheck(() => ({ status: 0, stderr: log }), '/x.mp4', 3);
  oneLine(r.stalled);
  expect(r.stalled).toMatch(/^freeze /);
  oneLine(`stalled: ${r.stalled}`);
  const failed = stallCheck(() => ({ status: 1, stderr: stderr('Error: bad input') }), '/x.mp4', 3);
  oneLine(failed.reason);
  expect(failed.reason).toBe('exit 1: Error: bad input');
});
