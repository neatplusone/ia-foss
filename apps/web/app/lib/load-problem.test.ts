import { describe, expect, it } from 'vitest';
import { loadProblem } from './load-problem';

describe('what a visitor is told when a page could not be loaded', () => {
  it('says to slow down when the archive is limiting them', () => {
    expect(loadProblem('ITEMS engine returned 429', 'This item')).toMatch(/wait a minute/);
  });
  it('otherwise says to try again, naming the thing, with no technical words', () => {
    for (const e of ['ITEMS engine returned 500', 'ITEMS engine unreachable', undefined, 'returned 4290']) {
      const m = loadProblem(e, 'This item');
      expect(m).toBe('This item could not be loaded right now. Please try again in a moment.');
      expect(m).not.toMatch(/engine|ITEMS|\d{3}/);
    }
  });
});
