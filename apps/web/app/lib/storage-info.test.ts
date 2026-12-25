import { describe, expect, it } from 'vitest';
import { fullness, shapeStore } from './storage-info';

const GB = 1024 ** 3;
describe('how much room the archive has left', () => {
  it('reads what a service reports', () => {
    expect(shapeStore({ backend: 'local', kept: true, freeBytes: String(40 * GB), totalBytes: String(100 * GB) })).toEqual({
      backend: 'local', kept: true, freeBytes: 40 * GB, totalBytes: 100 * GB,
    });
    expect(shapeStore({ backend: 's3', kept: true })).toMatchObject({ backend: 's3', freeBytes: null });
    expect(shapeStore({ backend: 'local', kept: false })).toMatchObject({ kept: false });
  });
  it('shows nothing rather than nonsense', () => {
    for (const bad of [null, 'x', { backend: 'local', freeBytes: '-5', totalBytes: '10' }, { backend: 'local', freeBytes: '20', totalBytes: '10' }, { backend: 'local', freeBytes: 5, totalBytes: 10 }]) {
      expect(shapeStore(bad).freeBytes).toBeNull();
    }
    expect(shapeStore({ backend: 'tape' }).backend).toBeNull();
  });
  it('warns when little is left', () => {
    const at = (free: number, total: number) => fullness({ backend: 'local', kept: true, freeBytes: free, totalBytes: total });
    expect(at(40 * GB, 100 * GB)).toEqual({ percentUsed: 60, low: false });
    expect(at(8 * GB, 100 * GB)).toEqual({ percentUsed: 92, low: true });
    expect(at(4 * GB, 20 * GB)).toEqual({ percentUsed: 80, low: true }); // under 5 GB
    expect(fullness({ backend: 's3', kept: true, freeBytes: null, totalBytes: null })).toBeNull();
  });
});
