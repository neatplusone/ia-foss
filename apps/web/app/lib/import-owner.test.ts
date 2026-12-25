import { describe, expect, it } from 'vitest';
import { onlyOwn, seesAllImports } from './import-owner';

describe('whose web import is whose', () => {
  it('owners and administrators see every import; others only their own', () => {
    const p = (role: string) => ({ userId: 'u', role, mayImport: true }) as never;
    expect(seesAllImports(p('owner'))).toBe(true);
    expect(seesAllImports(p('admin'))).toBe(true);
    expect(seesAllImports(p('moderator'))).toBe(false);
    expect(seesAllImports(p('uploader'))).toBe(false);
  });
  it('filters a list down to the ids given', () => {
    const jobs = [{ id: 'A', site: 'a.example' }, { id: 'B', site: 'b.example' }, { site: 'no id' }, { id: 5 }];
    expect(onlyOwn(jobs, new Set(['B', '5']))).toEqual([{ id: 'B', site: 'b.example' }]);
    expect(onlyOwn(jobs, new Set())).toEqual([]);
  });
});
