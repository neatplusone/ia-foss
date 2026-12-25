import { describe, expect, it } from 'vitest';
import { mergeUsage } from './storage-usage';
import { shapeSavers, shapeStore } from './storage-info';

const people = new Map([
  ['a', { name: 'Ann', email: 'ann@example.org', handle: 'ann' }],
  ['b', { name: 'Bo', email: 'bo@example.org', handle: null }],
]);

describe('who is using the archive’s storage', () => {
  it('puts uploads and saved pages on one line per account, largest first', () => {
    const rows = mergeUsage(
      [{ id: 'b', bytes: 500, items: 2 }, { id: 'a', bytes: 100, items: 1 }],
      [{ actor: 'a', bytes: 900, saves: 3 }],
      people,
    );
    expect(rows.map((r) => [r.name, r.uploadBytes, r.items, r.savedBytes, r.saves])).toEqual([
      ['Ann', 100, 1, 900, 3],
      ['Bo', 500, 2, 0, 0],
    ]);
  });
  it('keeps what belongs to no account, together', () => {
    const rows = mergeUsage(
      [{ id: null, bytes: 40, items: 1 }, { id: 'gone', bytes: 60, items: 2 }],
      [{ actor: 'also-gone', bytes: 5, saves: 1 }],
      people,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: null, uploadBytes: 100, items: 3, savedBytes: 5, saves: 1 });
  });
  it('reads what the web archive reports and drops what is malformed', () => {
    expect(shapeStore({ backend: 's3', kept: true, usedBytes: '2048', files: 3 })).toMatchObject({ backend: 's3', usedBytes: 2048, files: 3 });
    expect(shapeStore({ backend: 's3', usedBytes: -1, files: 'x' })).not.toHaveProperty('usedBytes');
    expect(
      shapeSavers({ savers: [{ actor: 'a', bytes: '10', saves: 2 }, { actor: '', bytes: '1', saves: 1 }, { actor: 'x', bytes: 5, saves: 1 }, null] }),
    ).toEqual([{ actor: 'a', bytes: 10, saves: 2 }]);
    expect(shapeSavers(null)).toEqual([]);
  });
});
