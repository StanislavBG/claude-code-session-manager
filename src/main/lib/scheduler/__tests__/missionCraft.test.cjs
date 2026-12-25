'use strict';

import { test, expect, beforeEach, afterEach } from 'vitest';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../../../config.cjs');
const { loadCraftNote, loadCraftNotes, listCraftNotes, CRAFT_NOTE_MAX } = require('../missionCraft.cjs');

let cwd;
const put = (id, text) => fs.writeFileSync(path.join(cwd, '.claude', 'craft', `${id}.md`), text);

beforeEach(() => {
  cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sm-craft-')));
  fs.mkdirSync(path.join(cwd, '.claude', 'craft'), { recursive: true });
  config.addAllowedRoot(cwd);
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

test('the shipped note holds the craft, without the role text or the tool list', () => {
  const note = loadCraftNote('game-3d-assets', {});
  expect(note).toMatchObject({ id: 'game-3d-assets', source: 'shipped' });
  for (const s of ['Sources of truth', 'Repeatable changes', 'Names are contracts', 'Inspect before you change', 'budget', 'Checks']) {
    expect(note.text).toContain(s);
  }
  expect(note.text).not.toMatch(/You are|mcp__|mcpServers|\b(?:forma|jolteon|bonedry)\b/i);
  expect(note.text).not.toContain('note cut at');
});

test('a project note loads; a shipped note wins over one of the same name', () => {
  put('posters', '  Big shapes first.\n');
  put('game-3d-assets', 'mine');
  expect(loadCraftNote('posters', { cwd })).toEqual({ id: 'posters', text: 'Big shapes first.', source: 'project' });
  expect(loadCraftNote('game-3d-assets', { cwd }).source).toBe('shipped');
  expect(listCraftNotes({ cwd })).toEqual(['game-3d-assets', 'posters']);
});

test('unknown, empty and unreadable notes say why and are not listed', () => {
  put('empty', ' \n');
  fs.mkdirSync(path.join(cwd, '.claude', 'craft', 'folder.md'));
  expect(loadCraftNotes(['nope', 'empty', 'folder'], { cwd })).toEqual([
    { id: 'nope', error: 'not found' },
    { id: 'empty', error: 'the file is empty' },
    { id: 'folder', error: 'not a file' },
  ]);
  expect(listCraftNotes({ cwd })).toEqual(['game-3d-assets']);
});

test.each(['../secret', 'a/b', '/etc/passwd', 'A', '', null, 'a\n'])('an unsafe id %j never reaches a path', (id) => {
  const validatePath = () => { throw new Error('a path was built'); };
  expect(loadCraftNote(id, { cwd }, { validatePath })).toMatchObject({ error: 'not a valid id' });
});

test('a project note is read through validatePath', () => {
  put('posters', 'x');
  const validatePath = () => { throw new Error('outside'); };
  expect(loadCraftNote('posters', { cwd }, { validatePath })).toEqual({ id: 'posters', error: 'could not be read' });
});

test('a long note is cut at the limit, and control characters that would refuse the spawn go', () => {
  put('long', 'a'.repeat(CRAFT_NOTE_MAX + 1));
  put('odd', 'a\x00b\x1b\tc');
  const { text } = loadCraftNote('long', { cwd });
  expect(text).toHaveLength(CRAFT_NOTE_MAX);
  expect(text).toMatch(/note cut at 8000 characters/);
  expect(loadCraftNote('odd', { cwd }).text).toBe('ab\tc');
});

test('a brief without craft loads nothing', () => {
  expect(loadCraftNotes(undefined, { cwd })).toEqual([]);
  expect(loadCraftNotes([], { cwd })).toEqual([]);
});
