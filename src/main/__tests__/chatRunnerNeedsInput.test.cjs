'use strict';
import { test, expect, vi } from 'vitest';
const cr = require('../chatRunner.cjs');

const ASK = 'Which one?\n<<<SM_NEEDS_INPUT>>>\n{"questions":[{"question":"A or B?"}]}';

test('fires once with sessionId+cwd on a needs-input turn', () => {
  expect(cr.splitStopSignal(ASK)).toBeTruthy();
  const l = vi.fn();
  const off = cr.onNeedsInput(l);
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', subtype: 'success', text: ASK });
  expect(l).toHaveBeenCalledTimes(1);
  expect(l).toHaveBeenCalledWith({ sessionId: 's1', cwd: '/p', text: 'Which one?' });
  expect(l.mock.calls[0][0].text).not.toMatch(/SM_NEEDS_INPUT/);
  off();
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', subtype: 'success', text: ASK });
  expect(l).toHaveBeenCalledTimes(1);
});

test('no fire without the stop signal or on error result', () => {
  const l = vi.fn();
  const off = cr.onNeedsInput(l);
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', subtype: 'success', text: 'done.' });
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', subtype: 'error_max_turns', text: ASK });
  expect(l).not.toHaveBeenCalled();
  off();
});

test('silent and scheduler turns never fire; throwing listener ignored', () => {
  const bad = vi.fn(() => { throw new Error('x'); });
  const l = vi.fn();
  const o1 = cr.onNeedsInput(bad); const o2 = cr.onNeedsInput(l);
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', silent: true, subtype: 'success', text: ASK });
  cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', origin: 'scheduler', subtype: 'success', text: ASK });
  expect(l).not.toHaveBeenCalled();
  expect(() => cr.noteNeedsInput({ sessionId: 's1', cwd: '/p', subtype: 'success', text: ASK })).not.toThrow();
  expect(l).toHaveBeenCalledTimes(1);
  o1(); o2();
});
