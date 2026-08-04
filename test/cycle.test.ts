import { describe, expect, it } from 'vitest';
import { findCycle, type CycleSample } from '../src/cycle.js';

/**
 * `stale` is written at record time. Upper case marks a step that carried new
 * information, lower case one that did not, which lets a whole trajectory be
 * written as a string: 'ABab' is A, B, then A and B again with nothing learned.
 */
const seq = (spec: string): CycleSample[] =>
  [...spec].map((character) => ({
    identity: character.toUpperCase(),
    label: character.toUpperCase(),
    stale: character === character.toLowerCase(),
  }));

describe('period', () => {
  it('finds a frozen step', () => {
    expect(findCycle(seq('Aaa'), 6, 3)?.period).toBe(1);
  });

  it('finds a two-step oscillation, which equality-with-previous never sees', () => {
    const trajectory = seq('ABabab');
    expect(trajectory.every((sample, index) => index === 0 || sample.identity !== trajectory[index - 1]?.identity)).toBe(
      true,
    );
    expect(findCycle(trajectory, 6, 3)?.period).toBe(2);
  });

  it('finds a three-step oscillation', () => {
    expect(findCycle(seq('ABCabcabc'), 6, 3)?.period).toBe(3);
  });

  it('reports the least period, not a multiple of it', () => {
    expect(findCycle(seq('ABababab'), 6, 3)?.period).toBe(2);
  });

  it('reports one rather than two for a repeated single step', () => {
    expect(findCycle(seq('Aaaaa'), 6, 3)?.period).toBe(1);
  });

  it('will not look past maxPeriod', () => {
    expect(findCycle(seq('ABCabcabc'), 2, 3)).toBeNull();
  });
});

describe('repetition count', () => {
  it('needs minRepeats traversals', () => {
    expect(findCycle(seq('ABab'), 6, 3)).toBeNull();
    expect(findCycle(seq('ABabab'), 6, 3)).not.toBeNull();
  });

  it('accepts two traversals when minRepeats says two', () => {
    expect(findCycle(seq('ABab'), 6, 2)?.period).toBe(2);
  });

  it('reports how far back the repetition actually extends', () => {
    expect(findCycle(seq('ABababababab'), 6, 3)?.repeats).toBe(6);
  });

  it('returns the final block, in order', () => {
    expect(findCycle(seq('ABCabcabc'), 6, 3)?.block).toEqual(['A', 'B', 'C']);
  });
});

describe('the staleness gate', () => {
  it('does not fire when the most recent traversal carried new information', () => {
    expect(findCycle(seq('ABababAB'), 6, 3)).toBeNull();
  });

  it('does not require the first traversal to have been stale', () => {
    // The first pass through a block is where the agent learns the block
    // exists. Demanding staleness over the whole tail would mean a cycle could
    // only be reported one traversal later than the evidence supports.
    expect(findCycle(seq('ABabab'), 6, 3)?.period).toBe(2);
  });

  it('fires on a repeat where only the middle step was ever informative', () => {
    expect(findCycle(seq('ABabab'), 6, 3)).not.toBeNull();
    expect(findCycle(seq('ABaBab'), 6, 3)).toBeNull();
  });

  it('ignores staleness beyond the traversals it is claiming about', () => {
    expect(findCycle(seq('XYZABabab'), 6, 3)?.period).toBe(2);
  });
});

describe('degenerate input', () => {
  it('returns null for an empty sequence', () => {
    expect(findCycle([], 6, 3)).toBeNull();
  });

  it('returns null for a sequence shorter than one full set of repetitions', () => {
    expect(findCycle(seq('aa'), 6, 3)).toBeNull();
  });

  it('returns null when nothing repeats', () => {
    expect(findCycle(seq('abcdefghij'), 6, 3)).toBeNull();
  });
});
