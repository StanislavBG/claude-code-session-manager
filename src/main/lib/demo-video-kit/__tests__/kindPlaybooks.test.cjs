/**
 * kindPlaybooks.test.cjs — the per-kind playbooks ship in the seeded kit and stay project-neutral.
 * Run: timeout 120 npx vitest run src/main/lib/demo-video-kit/__tests__/kindPlaybooks.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const { kitFiles } = require('../seedKit.cjs');

const KIT_DIR = path.join(__dirname, '..');
const TIKTOK_MD = path.join(KIT_DIR, 'kind-tiktok.md');
const readTiktok = () => fs.readFileSync(TIKTOK_MD, 'utf8');

test('kind-tiktok.md is seeded and states the TikTok format, contract and rules', () => {
  expect(kitFiles()).toContain('kind-tiktok.md');
  const md = readTiktok();
  for (const s of ['1080x1920', 'sm-demo-aspect', 'Season complete', 'smDemo.beats', '150 characters']) {
    expect(md).toContain(s);
  }
});

test('kind-tiktok.md series rule saves a season-complete outcome', () => {
  const md = readTiktok();
  expect(md).toContain('project_video_outcome_write');
  expect(md).toContain('Season complete');
  expect(md).toMatch(/outcome:\s*'season-complete'/);
  expect(md).toMatch(/review stage or the final stage/);
  expect(md).toContain('end PASS');
});

test('kind-tiktok.md passes projectRoot to sound.cjs and keeps a series episode\'s sounds', () => {
  const md = readTiktok();
  expect(md).toContain('projectRoot');
  expect(md).toContain('by the names the files use');
});

test('kind-tiktok.md holds no other project\'s own content', () => {
  expect(readTiktok()).not.toMatch(/burrow|bilko|zora|pesho|veggie|garden/i);
});

const MARKETING_MD = path.join(KIT_DIR, 'kind-marketing.md');
const readMarketing = () => fs.readFileSync(MARKETING_MD, 'utf8');

test('kind-marketing.md is seeded and states the Marketing format, grounding and kit rules', () => {
  expect(kitFiles()).toContain('kind-marketing.md');
  const md = readMarketing();
  for (const s of ['16:9', 'verbatim', 'capture.cjs', 'call to action', '-14 LUFS']) {
    expect(md).toContain(s);
  }
});

test('kind-marketing.md says how to request, embed and seek real product clips', () => {
  const md = readMarketing();
  expect(md).toContain("kind: 'clip'");
  expect(md).toContain('currentTime');
  expect(md).toMatch(/durationS[^\n]*2 to 6/);
  expect(md).toContain('<video muted playsinline preload="auto" src="data:video/mp4;base64,..."></video>');
  expect(md).toContain('t - clipStart');
  expect(md).toMatch(/No `controls`, no `autoplay`/);
  expect(md).toContain('dropped');
  expect(md).toMatch(/`durationS` must be a number/);
  expect(md).toContain('too-short');
  expect(md).toMatch(/dropped with the reason `stalled`/);
  expect(md).toMatch(/Clips count toward the document size cap/);
});

test('kind-marketing.md holds no other project\'s own content', () => {
  expect(readMarketing()).not.toMatch(/burrow|bilko|zora|pesho|veggie|garden/i);
});

const REAL_MD = path.join(KIT_DIR, 'kind-real-content.md');
const readReal = () => fs.readFileSync(REAL_MD, 'utf8');

test('kind-real-content.md is seeded, short, and states capture, target, report line and save-nothing rule', () => {
  expect(kitFiles()).toContain('kind-real-content.md');
  const md = readReal();
  expect(md.length).toBeLessThan(6000);
  for (const s of ['capture.cjs', 'Video target:', '0 drawn scenes, speech present', 'Save nothing', 'never record a season-complete outcome']) {
    expect(md).toContain(s);
  }
});

test('kind-real-content.md holds no other project\'s own content', () => {
  expect(readReal()).not.toMatch(/burrow|bilko|zora|pesho|veggie|garden/i);
});

test('kind-real-content.md records with signIn: true, falls back to signIn: false, keeps privacy and click rules', () => {
  const md = readReal();
  expect(md.length).toBeLessThan(6000);
  expect(md).toContain('signIn: true');
  expect(md).toContain('signIn: false');
  expect(md).toContain('900000');
  expect(md).toMatch(/Never submit,\s+buy, delete,? sign out/);
  expect(md).toMatch(/never read names, emails or other personal data/i);
  expect(md).toMatch(/account, billing, security or admin/);
  expect(md).not.toMatch(/Record only public pages/);
});

test('kind-real-content.md: page-load-failed skips only that page; a clip whose clickUrl leaves the origin is skipped', () => {
  const md = readReal();
  expect(md.length).toBeLessThan(6000);
  expect(md).toMatch(/page-load-failed[^\n]*only skips that page/);
  expect(md).toMatch(/does not switch later pages to\s+`signIn: false`/);
  expect(md).toMatch(/`clickUrl` leaves the target origin/);
});

test('both kind playbooks speak every narration line, whatever its voice, through character.cjs', () => {
  for (const read of [readTiktok, readMarketing]) {
    const md = read().replace(/\s+/g, ' ');
    const soundBullet = md.match(/- sound\.cjs: .*?(?= - export\.cjs: )/)?.[0];
    expect(soundBullet).toContain('Speak every narration line, whatever its voice, with `node character.cjs speak spec.json` first.');
    expect(md).not.toContain('with a command voice, speak its lines');
  }
});

test("every kit playbook says persona only for the project's saved character; the builder's rules are the mission", () => {
  const SAVED_CHARACTER = /\b(?:project persona|persona look|persona's voice|persona's own)\b/gi;
  const files = fs.readdirSync(KIT_DIR).filter((f) => f.endsWith('.md'));
  expect(files).toContain('cast.md');
  const wrong = [];
  for (const f of files) {
    const rest = fs.readFileSync(path.join(KIT_DIR, f), 'utf8').replace(/\s+/g, ' ').replace(SAVED_CHARACTER, '#');
    for (const m of rest.matchAll(/\bpersona\b/gi)) wrong.push(`${f}: ${rest.slice(Math.max(0, m.index - 30), m.index + 40)}`);
  }
  expect(wrong).toEqual([]);
});
