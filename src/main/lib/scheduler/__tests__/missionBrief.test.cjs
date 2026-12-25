'use strict';
import { test, expect, describe } from 'vitest';
const { normalizeMissionBrief, renderMissionBrief, MISSION_LIMITS } = require('../missionBrief.cjs');

const quality = (over = {}) => ({ id: 'clear-copy', name: 'Clear copy', guide: 'Reads well aloud.', pass: 8, ...over });
const brief = (over = {}) => ({ outcome: 'A landing page that sells.', qualities: [quality()], ...over });

describe('normalizeMissionBrief', () => {
  test('fills the defaults and trims', () => {
    expect(normalizeMissionBrief(brief({ outcome: '  Win.\nTwice.  ', limits: [' no new deps '] }))).toEqual({
      ok: true,
      value: {
        outcome: 'Win.\nTwice.', references: [], limits: ['no new deps'], tools: [], craft: [],
        qualities: [quality()], maxRounds: 4, noGainRounds: 2,
      },
    });
  });

  test('keeps given rounds and is idempotent', () => {
    const { value } = normalizeMissionBrief(brief({ maxRounds: 8, noGainRounds: 8 }));
    expect(value).toMatchObject({ maxRounds: 8, noGainRounds: 8 });
    expect(normalizeMissionBrief(value)).toEqual({ ok: true, value });
  });

  test('accepts maxRounds 1 without noGainRounds', () => {
    const r = normalizeMissionBrief(brief({ maxRounds: 1 }));
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ maxRounds: 1, noGainRounds: 1 });
  });

  test('does not mutate its input', () => {
    const input = Object.freeze(brief({ outcome: ' x ' }));
    normalizeMissionBrief(input);
    expect(input).toEqual(brief({ outcome: ' x ' }));
  });

  test.each([
    ['missing outcome', { qualities: [quality()] }, 'outcome'],
    ['blank outcome', brief({ outcome: '  ' }), 'outcome'],
    ['over-long outcome', brief({ outcome: 'a'.repeat(2001) }), 'outcome'],
    ['missing qualities', { outcome: 'x' }, 'qualities'],
    ['empty qualities', brief({ qualities: [] }), 'qualities'],
    ['too many qualities', brief({ qualities: Array.from({ length: 7 }, (_, i) => quality({ id: `q-${i}` })) }), 'qualities'],
    ['duplicate quality id', brief({ qualities: [quality(), quality({ name: 'Other' })] }), 'qualities[1].id'],
    ['non-kebab quality id', brief({ qualities: [quality({ id: 'Not Kebab' })] }), 'qualities[0].id'],
    ['pass 0', brief({ qualities: [quality({ pass: 0 })] }), 'qualities[0].pass'],
    ['pass 11', brief({ qualities: [quality({ pass: 11 })] }), 'qualities[0].pass'],
    ['fractional pass', brief({ qualities: [quality({ pass: 7.5 })] }), 'qualities[0].pass'],
    ['maxRounds 0', brief({ maxRounds: 0 }), 'maxRounds'],
    ['maxRounds 9', brief({ maxRounds: 9 }), 'maxRounds'],
    ['noGainRounds above maxRounds', brief({ maxRounds: 2, noGainRounds: 3 }), 'noGainRounds'],
    ['noGainRounds above the default maxRounds', brief({ noGainRounds: 5 }), 'noGainRounds'],
    ['unknown key', brief({ budget: 3 }), 'budget'],
    ['unknown quality key', brief({ qualities: [quality({ weight: 2 })] }), 'weight'],
    ['absolute reference', brief({ references: ['/etc/passwd'] }), 'references[0]'],
    ['home reference', brief({ references: ['~/notes.md'] }), 'references[0]'],
    ['Windows absolute reference', brief({ references: ['C:\\a.md'] }), 'references[0]'],
    ['parent reference', brief({ references: ['docs/ok.md', 'docs/../../x'] }), 'references[1]'],
    ['backslash parent reference', brief({ references: ['docs\\..\\x'] }), 'references[0]'],
    ['over-long limit', brief({ limits: ['a'.repeat(301)] }), 'limits[0]'],
    ['too many tools', brief({ tools: Array(11).fill('browser') }), 'tools'],
    ['a fourth craft id', brief({ craft: ['a', 'b', 'c', 'd'] }), 'craft'],
    ['a repeated craft id', brief({ craft: ['a', 'b', 'a'] }), 'craft[2]'],
    ['an unsafe craft id', brief({ craft: ['../secret'] }), 'craft[0]'],
    ['control character in outcome', brief({ outcome: 'a\u0007b' }), 'outcome'],
    ['newline in a quality name', brief({ qualities: [quality({ name: 'a\nb' })] }), 'qualities[0].name'],
    ['newline in a limit', brief({ limits: ['a\nb'] }), 'limits[0]'],
  ])('refuses %s', (_name, input, field) => {
    const r = normalizeMissionBrief(input);
    expect(r.ok).toBe(false);
    expect(r.error).toContain(field);
  });

  test('keeps up to three craft ids, and never renders them', () => {
    const withCraft = brief({ craft: ['a', 'game-3d-assets', 'c'] });
    expect(normalizeMissionBrief(withCraft).value.craft).toEqual(['a', 'game-3d-assets', 'c']);
    expect(renderMissionBrief(withCraft)).toBe(renderMissionBrief(brief()));
  });

  test('a file name that merely contains two dots is fine', () => {
    expect(normalizeMissionBrief(brief({ references: ['docs/a..b.md'] })).ok).toBe(true);
  });

  test('never throws', () => {
    const hostile = { get outcome() { throw new Error('boom'); } };
    for (const v of [undefined, null, 3, 'x', [], () => {}, hostile]) {
      expect(normalizeMissionBrief(v)).toMatchObject({ ok: false, error: expect.any(String) });
      expect(renderMissionBrief(v)).toBe('');
    }
  });
});

describe('renderMissionBrief', () => {
  const full = brief({
    references: ['docs/brand.md'], limits: ['No new dependencies'], tools: ['browser screenshots'],
    qualities: [quality({ guide: 'Reads well.\nNo jargon.' }), quality({ id: 'fast', name: 'Fast', guide: 'Loads at once.', pass: 6 })],
  });

  test('renders every part, one line per quality', () => {
    const lines = renderMissionBrief(normalizeMissionBrief(full).value).split('\n');
    for (const line of ['A landing page that sells.', '- docs/brand.md', '- No new dependencies', '- browser screenshots']) {
      expect(lines).toContain(line);
    }
    expect(lines.filter((l) => l.includes('pass mark'))).toEqual([
      '- **Clear copy** (`clear-copy`, pass mark 8/10): Reads well. No jargon.',
      '- **Fast** (`fast`, pass mark 6/10): Loads at once.',
    ]);
  });

  test('is the same text for the same input', () => {
    expect(renderMissionBrief(structuredClone(full))).toBe(renderMissionBrief(full));
  });

  test('says none for an empty list', () => {
    expect(renderMissionBrief(brief())).toContain('## References\n\nnone');
  });
});

test('MISSION_LIMITS is frozen', () => {
  expect(Object.isFrozen(MISSION_LIMITS)).toBe(true);
  expect(MISSION_LIMITS).toMatchObject({ outcomeMax: 2000, qualitiesMax: 6, roundsMax: 8, maxRoundsDefault: 4 });
});
