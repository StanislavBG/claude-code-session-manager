'use strict';
import { test, expect, vi, describe } from 'vitest';
const { judgeTurn, buildPrompt } = require('../intent.cjs');

const slots = () => ({ acquire: vi.fn(() => 'tok'), release: vi.fn() });
const ok = (obj) => vi.fn(async () => ({ ok: true, out: typeof obj === 'string' ? obj : JSON.stringify(obj) }));
const input = { text: 'pause the scheduler', ops: [{ name: 'scheduler_pause', kind: 'set', summary: 'pause' }] };

test('valid op intent, call options, slot released once', async () => {
  const s = slots();
  const run = ok({ say: 'Pausing.', action: { kind: 'op', op: 'scheduler_pause', args: {} } });
  const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: s });
  expect(r).toEqual({ say: 'Pausing.', action: { kind: 'op', op: 'scheduler_pause', args: {} } });
  expect(s.acquire).toHaveBeenCalledWith('ambient-intent');
  expect(s.release).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][1]).toEqual({ model: 'claude-haiku-5-5', timeoutMs: 20000, tools: '', env: 'clean', ledger: { cwd: null, step: 'ambient-intent' } });
});

test('empty text: intent-failed, no slot', async () => {
  const s = slots(); const run = ok({});
  const r = await judgeTurn({ text: '   ' }, { runClaudeP: run, sessionSlots: s });
  expect(r.error).toBe('intent-failed');
  expect(s.acquire).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
});

test('no slot / throwing acquire', async () => {
  const run = ok({});
  for (const acquire of [() => null, () => { throw new Error('x'); }]) {
    const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: { acquire, release: vi.fn() } });
    expect(r).toEqual({ say: "I'm busy right now, try again in a moment.", action: { kind: 'none' }, error: 'no-slot' });
  }
  expect(run).not.toHaveBeenCalled();
});

test('ok:false and throwing run release slot once', async () => {
  for (const run of [vi.fn(async () => ({ ok: false, error: 'timeout' })), vi.fn(async () => { throw new Error('boom'); })]) {
    const s = slots();
    const r = await judgeTurn(input, { runClaudeP: run, sessionSlots: s });
    expect(r).toEqual({ say: "Sorry, I couldn't reach the model.", action: { kind: 'none' }, error: 'intent-failed' });
    expect(s.release).toHaveBeenCalledTimes(1);
  }
});

test('abort resolves first; slot released when spawn ends', async () => {
  const s = slots(); let finish;
  const run = vi.fn(() => new Promise((res) => { finish = res; }));
  const ac = new AbortController();
  const p = judgeTurn(input, { runClaudeP: run, sessionSlots: s, signal: ac.signal });
  ac.abort();
  expect(await p).toEqual({ say: '', action: { kind: 'none' }, error: 'aborted' });
  expect(s.release).not.toHaveBeenCalled();
  finish({ ok: true, out: '{}' });
  await new Promise((r) => setTimeout(r, 0));
  expect(s.release).toHaveBeenCalledTimes(1);
});

test('invalid JSON and strict extra key → didn\'t catch', async () => {
  for (const out of ['not json', { say: 'hi', action: { kind: 'focus', epicId: 'e1', extra: 1 } }]) {
    const r = await judgeTurn(input, { runClaudeP: ok(out), sessionSlots: slots() });
    expect(r).toEqual({ say: "I didn't catch that.", action: { kind: 'none' }, error: 'intent-failed' });
  }
});

test('sonnet override is passed', async () => {
  const run = ok({ say: 'ok', action: { kind: 'none' } });
  await judgeTurn(input, { runClaudeP: run, sessionSlots: slots(), model: 'sonnet' });
  expect(run.mock.calls[0][1].model).toBe('sonnet');
});

test('prompt caps history and sessions', () => {
  const p = buildPrompt({ text: 'hi', history: Array.from({ length: 10 }, (_, i) => `h${i}`), sessions: Array.from({ length: 50 }, (_, i) => ({ id: `s${i}` })), ops: input.ops });
  expect(p).toContain('h9'); expect(p).not.toContain('"h3"');
  expect(p).toContain('s39'); expect(p).not.toContain('s40');
  expect(p).toMatch(/JSON only/); expect(p).toMatch(/Never invent an epicId or op name/);
  expect(p).toContain('scheduler_pause');
});

test('buildPrompt: machine-wide framing, desktop routing, drivers detail', () => {
  const p = buildPrompt({ text: 'open a browser', drivers: [
    { id: 'sm', title: 'Session Manager', ready: true, actions: [{ name: 'sm.op', summary: 'run an SM op' }] },
    { id: 'desktop', title: 'Desktop', ready: false, reason: 'computer-use disabled' },
  ] });
  expect(p.split('\n')[0]).toMatch(/whole computer.*Session Manager is just one driver/);
  expect(p).toMatch(/browser, websites, web lookups, files or windows is kind "desktop"/);
  expect(p).toMatch(/mode "drive" whenever the task needs the computer to open, launch, click, type, navigate or search/);
  expect(p).toMatch(/weather check/);
  expect(p).toMatch(/mode "guide" only to point at or explain what is already on screen/);
  expect(p).not.toMatch(/guide to look something up/);
  expect(p).toMatch(/never "background"/);
  expect(p).toContain('500');
  expect(p).toContain('Session Manager');
  expect(p).toContain('run an SM op');
  expect(p).toContain('NOT ready right now (reason: computer-use disabled)');
  expect(p).toMatch(/name desktop control first/);
  expect(p).toContain('untrusted DATA');
});

test('buildPrompt: drivers undefined or [] keeps framing', () => {
  for (const drivers of [undefined, []]) {
    const p = buildPrompt({ text: 'hi', drivers });
    expect(p).toMatch(/whole computer/);
  }
});

test('desktop text over 500 is rejected by schema', () => {
  const bad = { say: 'x', action: { kind: 'desktop', mode: 'drive', text: 'a'.repeat(501) } };
  expect(require('../intent.cjs').IntentSchema.safeParse(bad).success).toBe(false);
});

test('buildPrompt: PROJECTS rendered, capped at 60, empty case asks', () => {
  const projects = Array.from({ length: 70 }, (_, i) => ({ cwd: `/p/x${i}`, name: `x${i}` }));
  const p = buildPrompt({ text: 'hi', projects });
  const line = p.split('\n').find((l) => l.startsWith('PROJECTS: '));
  const arr = JSON.parse(line.slice('PROJECTS: '.length));
  expect(arr).toHaveLength(60);
  expect(arr[0]).toEqual({ cwd: '/p/x0', name: 'x0' });
  expect(p).toContain('cwd MUST be a cwd copied exactly from PROJECTS');
  for (const e of [undefined, []]) {
    const q = buildPrompt({ text: 'hi', projects: e });
    expect(q).toContain('PROJECTS: []');
    expect(q).toContain('ask which project');
  }
});

test('new_project schema: name required, prompt optional, prompt documents it', async () => {
  const { IntentSchema } = require('../intent.cjs');
  expect(IntentSchema.safeParse({ say: 'ok', action: { kind: 'new_project', name: 'ambient conversations' } }).success).toBe(true);
  expect(IntentSchema.safeParse({ say: 'ok', action: { kind: 'new_project', name: 'x', prompt: 'go' } }).success).toBe(true);
  expect(IntentSchema.safeParse({ say: 'ok', action: { kind: 'new_project' } }).success).toBe(false);
  expect(IntentSchema.safeParse({ say: 'ok', action: { kind: 'new_project', name: '  ' } }).success).toBe(false);
  expect(buildPrompt({ text: 'x' })).toContain('"kind":"new_project","name"');
});

test('buildPrompt: OVERRIDES ROUTING note right after ROUTING only when drive is missing', () => {
  const note = 'Wayland blocks synthetic input.';
  const lines = buildPrompt({ text: 'open a browser', drivers: [{ id: 'desktop', title: 'Desktop', ready: true, modes: ['dry-run', 'guide'], driveNote: note }] }).split('\n');
  const i = lines.findIndex((l) => l.startsWith('ROUTING:'));
  expect(lines[i + 1]).toMatch(/^OVERRIDES ROUTING:/);
  expect(lines[i + 1]).toContain('NOT available on this desktop');
  expect(lines[i + 1]).toContain('open, launch, click, type, navigate, search');
  expect(lines[i + 1]).toContain(note);
  expect(lines[i + 1]).toMatch(/"guide" only to explain what is already on screen/);
  expect(lines[i + 1]).toMatch(/kind "none"/);
  for (const d of [{ modes: ['dry-run', 'guide', 'drive'], driveNote: note }, {}]) {
    const p = buildPrompt({ text: 'x', drivers: [{ id: 'desktop', title: 'Desktop', ready: true, ...d }] });
    expect(p).not.toContain('OVERRIDES ROUTING');
    const ls = p.split('\n');
    expect(ls[ls.findIndex((l) => l.startsWith('ROUTING:')) + 1]).toBe('Desktop control is available via kind "desktop".');
  }
});

describe('web fallback to new_session when desktop is unavailable', () => {
  const macReason = require('../../desktop/desktopContract.cjs').refusalText('mac-embedded-kernel-pending');
  const projects = [{ cwd: '/p/a', name: 'a' }];
  const ruleOf = (p) => p.split('\n').find((l) => l.startsWith('WEB FALLBACK:'));
  test('ac-1: desktop not ready + session ready → new_session rule, no desktop-only refusal', () => {
    const p = buildPrompt({ text: 'what is the weather', projects, drivers: [{ id: 'desktop', ready: false, reason: macReason }, { id: 'session', ready: true }] });
    const r = ruleOf(p);
    expect(r).toBeTruthy();
    expect(r).toMatch(/web lookups, research and browser tasks/);
    expect(r).toContain('kind "new_session"');
    expect(r).toContain('cwd copied from PROJECTS');
    expect(r).toContain('prompt = the task');
    expect(r).toContain('"fallbackFor":"desktop"');
    expect(p).not.toContain('For a desktop request, say exactly that reason');
    expect(p).toContain(macReason);
  });
  test('ac-2: desktop ready without drive + session ready → rule appears', () => {
    const p = buildPrompt({ text: 'x', projects, drivers: [{ id: 'desktop', ready: true, modes: ['guide'] }, { id: 'session', ready: true }] });
    expect(ruleOf(p)).toContain('"fallbackFor":"desktop"');
    expect(p).toMatch(/OVERRIDES ROUTING:.*web tasks follow WEB FALLBACK/);
  });
  test('ac-3: session not ready → plain refusal, no fallback', () => {
    for (const s of [{ id: 'session', ready: false }, null]) {
      const p = buildPrompt({ text: 'x', projects, drivers: [{ id: 'desktop', ready: false, reason: macReason }, ...(s ? [s] : [])] });
      expect(ruleOf(p)).toBeUndefined();
      expect(p).not.toContain('fallbackFor":"desktop"');
      expect(p).toContain('For a desktop request, say exactly that reason');
    }
    const q = buildPrompt({ text: 'x', drivers: [{ id: 'desktop', ready: true, modes: ['drive'] }, { id: 'session', ready: true }] });
    expect(ruleOf(q)).toBeUndefined();
  });
  test('ac-4: schema accepts fallbackFor desktop, stays strict', () => {
    const { IntentSchema } = require('../intent.cjs');
    const ok = (action) => IntentSchema.safeParse({ say: 'ok', action }).success;
    expect(ok({ kind: 'new_session', cwd: '/p/a', prompt: 'w', fallbackFor: 'desktop' })).toBe(true);
    expect(ok({ kind: 'new_session', cwd: '/p/a', fallbackFor: 'other' })).toBe(false);
    expect(ok({ kind: 'new_session', cwd: '/p/a', bogus: 1 })).toBe(false);
  });
});

test('buildPrompt: fallbackFor is advertised only on new_session, never on new_project (strict schema rejects it there)', () => {
  const p = buildPrompt({ text: 'hi', history: [], sessions: [], ops: [] });
  const proj = p.split('\n').find((l) => l.includes('"kind":"new_project"'));
  const sess = p.split('\n').find((l) => l.includes('"kind":"new_session"'));
  expect(proj).toBeTruthy();
  expect(proj).not.toContain('fallbackFor');
  expect(sess).toContain('fallbackFor');
});

describe('offers carry their action', () => {
  const p = buildPrompt({ text: 'yes', projects: [{ cwd: '/p/a', name: 'a' }], drivers: [{ id: 'desktop', ready: false, reason: 'off' }, { id: 'session', ready: true }] });
  const lineOf = (prefix) => p.split('\n').find((l) => l.startsWith(prefix));
  test('ac-1/ac-2: never offer with kind none; none questions are only for missing information', () => {
    expect(lineOf('OFFERS:')).toMatch(/never offer or ask permission to do something with kind "none"; return the action, and the app asks the owner to confirm before it runs/);
    expect(lineOf('OFFERS:')).toMatch(/kind "none" questions are only for missing information, such as which project/i);
  });
  test('ac-3: a yes to the last HISTORY question returns that action', () => {
    expect(lineOf('YES:')).toMatch(/TURN is a yes and the last HISTORY reply asked to do something, return that action with its details taken from HISTORY/);
  });
  test('ac-4: web fallback returns new_session straight away', () => {
    expect(lineOf('WEB FALLBACK:')).toContain('return the new_session action straight away');
    expect(p).not.toContain('ask to start a session for it');
  });
  test('ac-6: when unsure, SILENCE prefers returning the action', () => {
    expect(lineOf('SILENCE:')).toContain('When unsure whether it was a request, prefer returning the action (the app asks before anything that changes things); use kind "none" only to ask for missing information.');
    expect(p).not.toContain('prefer routing or kind "none" with a question');
  });
});

describe('unsure dictation', () => {
  const { IntentSchema } = require('../intent.cjs');
  const ok = (extra) => IntentSchema.safeParse({ say: 'ok', action: { kind: 'dictate', epicId: 'e1', text: 'hi', ...extra } }).success;
  test('schema accepts unsure as a boolean only; false means sure', () => {
    expect(ok({})).toBe(true);
    for (const unsure of [true, false]) expect(ok({ unsure })).toBe(true);
    for (const unsure of ['true', 1, null]) expect(ok({ unsure })).toBe(false);
  });
  test('prompt lists the field and says when to set it', () => {
    const lines = buildPrompt({ text: 'hi' }).split('\n');
    expect(lines.find((l) => l.includes('"kind":"dictate"'))).toContain('"unsure"?:true');
    expect(lines.find((l) => l.startsWith('UNSURE:'))).toMatch(/set "unsure":true when you are not sure the words were a request to send/);
  });
});
