'use strict';
import { test, expect } from 'vitest';
const { parseScriptPress, pressLines, videoLengthsFor, VIDEO_KINDS, KIND_SLUGS } = require('../videoPressLines.cjs');

test('Real content kind, slug and lengths', () => {
  expect(VIDEO_KINDS).toContain('Real content');
  expect(KIND_SLUGS['real-content']).toBe('Real content');
  expect(videoLengthsFor('Real content')).toEqual([30, 60, 120, 180, 300]);
});

test('Real content target must be an http(s) URL, no credentials, <= 300 chars', () => {
  const long = `https://example.com/${'a'.repeat(281)}`;
  expect(long.length).toBe(301);
  for (const target of [undefined, '', 'example.com', 'ftp://x', 'https://u:p@example.com', long]) {
    const r = parseScriptPress({ kind: 'real-content', target });
    expect(r.ok).toBe(false);
    expect(r.error).not.toMatch(/\n/);
  }
  expect(parseScriptPress({ kind: 'Real content', target: 'https://example.com' }).ok).toBe(true);
});

test('Real content press is always Character: off and names its target', () => {
  for (const body of [{ kind: 'real-content', target: 'https://example.com' }, { kind: 'real-content', target: 'https://example.com', character: true }]) {
    const r = parseScriptPress(body);
    expect(r.ok).toBe(true);
    const lines = pressLines(r.cfg);
    expect(lines).toContain('Video kind: Real content');
    expect(lines).toContain('Video target: https://example.com');
    expect(lines).toContain('Character: off');
  }
});
