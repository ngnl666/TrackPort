import { describe, expect, it } from 'vitest';
import { steadyIndexes } from './export.processor.js';

describe('steadyIndexes', () => {
  it('keeps the longest run already in order, so the fewest songs move', () => {
    // E A B C D -> A B C D E: only E moves (bringing A..D forward one by one would take 4)
    expect([...steadyIndexes([4, 0, 1, 2, 3])].sort()).toEqual([1, 2, 3, 4]);
    expect(steadyIndexes([0, 1, 2]).size).toBe(3);
    expect(steadyIndexes([2, 1, 0]).size).toBe(1);
    expect(steadyIndexes([])).toEqual(new Set());
    expect([...steadyIndexes([1, 3, 0, 2, 4])].length).toBe(3);
  });
});
