import { describe, expect, it } from 'vitest';
import { shortList } from './short-list';

describe('a long list of imports', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ id: i, running: i === 9 }));
  it('shows what is running and the five most recent finished ones', () => {
    expect(shortList(rows, (r) => r.running, false).map((r) => r.id)).toEqual([0, 1, 2, 3, 4, 9]);
  });
  it('shows everything when asked', () => {
    expect(shortList(rows, (r) => r.running, true)).toHaveLength(12);
  });
});
