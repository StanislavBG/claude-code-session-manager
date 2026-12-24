'use strict';
// fb_mxtcnf36_lld8msfx: short whole messages + queued human prompts.
const ledger = require('../humanPromptLedger.cjs');

beforeEach(() => ledger._resetForTests());

test('a short whole message is found by findHumanWords, never by findHumanPromptContaining', () => {
  ledger.recordHumanPrompt('s1', 'and setup all', 1000);
  expect(ledger.findHumanPromptContaining('s1', 'and setup all', 1000)).toBeNull();
  expect(ledger.findHumanWords('s1', 'And  setup all', 1000)).toMatchObject({ text: 'and setup all' });
});

test('a short quote matches a whole message only, not part of a longer one', () => {
  ledger.recordHumanPrompt('s1', 'please setup all the remaining things now', 1000);
  expect(ledger.findHumanWords('s1', 'setup all', 1000)).toBeNull();
});

test('a queued human prompt (recorded at enqueue) is found before delivery; delivery within 1 s dedupes', () => {
  ledger.recordHumanPrompt('s1', 'please queue up this long request text', 1000);
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', 1100)).not.toBeNull();
  expect(ledger.findHumanWords('s1', 'queue up this long request', 1100)).not.toBeNull();
  ledger.recordHumanPrompt('s1', 'please queue up this long request text', 1500, 'agent turn');
  for (let i = 0; i < 9; i++) ledger.recordHumanPrompt('s1', `filler prompt number ${i} here`, 1600);
  // Only one entry for the duplicate: it survives 9 more pushes (cap 10).
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', 1700)).not.toBeNull();
});

test('removeQueuedPrompt clears the queued mark on every same-text entry of the session', () => {
  const text = 'please queue up this long request text';
  ledger.recordHumanPrompt('s1', text, 1000, undefined, { queued: true });
  ledger.recordHumanPrompt('s1', text, 5000, undefined, { queued: true });
  expect(ledger.__entryCountForTest('s1')).toBe(2);
  ledger.removeQueuedPrompt('s1', text);
  // No queued mark left: a fresh delivery records a NEW entry (none is consumed).
  ledger.recordHumanPrompt('s1', text, 60000);
  expect(ledger.__entryCountForTest('s1')).toBe(3);
  expect(ledger.findHumanPromptContaining('s1', 'queue up this long request', 60000)).not.toBeNull();
});
