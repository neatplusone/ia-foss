import { describe, expect, it, vi } from 'vitest';

vi.mock('@ia-foss/db', () => ({ getPrisma: () => ({}) }));
import { importNotice } from './import-state';

describe('what an item page says about an unfinished copy', () => {
  it('says nothing for a finished copy or an item that was never copied', () => {
    expect(importNotice(null)).toBeNull();
    expect(importNotice({ status: 'done', filesDone: 13, filesTotal: 13 })).toBeNull();
  });
  it('says a running copy is still arriving, with the count', () => {
    expect(importNotice({ status: 'running', filesDone: 12, filesTotal: 13 })).toBe(
      'This item is still being copied from archive.org. 12 of 13 files are here so far.',
    );
  });
  it('says a stopped, failed or partly fetched copy is not complete', () => {
    for (const status of ['incomplete', 'failed', 'canceled']) {
      expect(importNotice({ status, filesDone: 12, filesTotal: 13 })).toMatch(/^This copy from archive\.org is not complete/);
    }
  });
});
