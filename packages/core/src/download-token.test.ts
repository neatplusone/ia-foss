import { describe, expect, it } from 'vitest';
import {
  ACCESS_RESTRICTED_KEY,
  downloadTokenExpiry,
  isRestrictedValue,
  signCompressToken,
  signDownloadToken,
  verifyCompressToken,
  verifyDownloadToken,
} from './download-token.js';

const SECRET = 'x'.repeat(32);
const NOW = 1_700_000_000;

describe('isRestrictedValue', () => {
  it('treats true/1/yes/on (any case, trimmed) as restricted', () => {
    for (const v of ['true', 'TRUE', ' 1 ', 'yes', 'On']) expect(isRestrictedValue(v)).toBe(true);
  });
  it('treats everything else as not restricted', () => {
    for (const v of ['false', '0', 'no', '', undefined, null, 'public'])
      expect(isRestrictedValue(v)).toBe(false);
  });
  it('exposes the archive.org metadata key', () => {
    expect(ACCESS_RESTRICTED_KEY).toBe('access-restricted-item');
  });
});

describe('signDownloadToken / verifyDownloadToken', () => {
  const bound = { identifier: 'item1', filename: 'dir/file.bin' };
  const exp = downloadTokenExpiry(NOW, 3600);

  it('verifies a freshly minted, unexpired token', () => {
    const token = signDownloadToken({ ...bound, exp }, SECRET);
    expect(verifyDownloadToken(token, bound, SECRET, NOW)).toBe(true);
  });

  it('rejects an expired token', () => {
    const token = signDownloadToken({ ...bound, exp: NOW - 1 }, SECRET);
    expect(verifyDownloadToken(token, bound, SECRET, NOW)).toBe(false);
    // Exactly at exp is also rejected (strictly greater than now required).
    const atNow = signDownloadToken({ ...bound, exp: NOW }, SECRET);
    expect(verifyDownloadToken(atNow, bound, SECRET, NOW)).toBe(false);
  });

  it('is bound to the filename — a token for one file does not unlock another', () => {
    const token = signDownloadToken({ ...bound, exp }, SECRET);
    expect(verifyDownloadToken(token, { ...bound, filename: 'other.bin' }, SECRET, NOW)).toBe(false);
  });

  it('is bound to the identifier', () => {
    const token = signDownloadToken({ ...bound, exp }, SECRET);
    expect(verifyDownloadToken(token, { ...bound, identifier: 'item2' }, SECRET, NOW)).toBe(false);
  });

  it('rejects a token signed with a different secret', () => {
    const token = signDownloadToken({ ...bound, exp }, 'y'.repeat(32));
    expect(verifyDownloadToken(token, bound, SECRET, NOW)).toBe(false);
  });

  it('rejects a tampered expiry (signature covers exp)', () => {
    const token = signDownloadToken({ ...bound, exp }, SECRET);
    const forged = `${exp + 10_000}.${token.slice(token.indexOf('.') + 1)}`;
    expect(verifyDownloadToken(forged, bound, SECRET, NOW)).toBe(false);
  });

  it('rejects malformed tokens without throwing', () => {
    for (const t of ['', '.', 'abc', 'abc.def', `${exp}.`, `.sig`, `${exp}sig`])
      expect(verifyDownloadToken(t, bound, SECRET, NOW)).toBe(false);
  });
});

describe('signCompressToken / verifyCompressToken', () => {
  const exp = downloadTokenExpiry(NOW, 3600);

  it('verifies a freshly minted, unexpired whole-item ZIP token', () => {
    const token = signCompressToken({ identifier: 'item1', exp }, SECRET);
    expect(verifyCompressToken(token, { identifier: 'item1' }, SECRET, NOW)).toBe(true);
  });

  it('is bound to the identifier and expiry', () => {
    const token = signCompressToken({ identifier: 'item1', exp }, SECRET);
    expect(verifyCompressToken(token, { identifier: 'item2' }, SECRET, NOW)).toBe(false);
    const expired = signCompressToken({ identifier: 'item1', exp: NOW }, SECRET);
    expect(verifyCompressToken(expired, { identifier: 'item1' }, SECRET, NOW)).toBe(false);
  });

  it('lives in a disjoint scope from file tokens — neither verifies as the other', () => {
    // A file token (even one literally named for the old "__compress__" sentinel) must never
    // authorize the ZIP, and a ZIP token must never authorize a file download.
    const fileTok = signDownloadToken(
      { identifier: 'item1', filename: '__compress__', exp },
      SECRET,
    );
    expect(verifyCompressToken(fileTok, { identifier: 'item1' }, SECRET, NOW)).toBe(false);

    const zipTok = signCompressToken({ identifier: 'item1', exp }, SECRET);
    expect(
      verifyDownloadToken(zipTok, { identifier: 'item1', filename: '__compress__' }, SECRET, NOW),
    ).toBe(false);
  });

  it('rejects malformed ZIP tokens without throwing', () => {
    for (const t of ['', '.', 'abc', `${exp}.`, `.sig`])
      expect(verifyCompressToken(t, { identifier: 'item1' }, SECRET, NOW)).toBe(false);
  });
});

describe('staff tokens', () => {
  const SECRET = 'k'.repeat(40);
  const bound = { identifier: 'it', filename: 'a.bin' };
  it('open exactly one file until they expire, and are no other kind of token', async () => {
    const m = await import('./download-token.js');
    const t = m.signStaffFileToken({ ...bound, exp: 2000 }, SECRET);
    expect(m.verifyStaffFileToken(t, bound, SECRET, 1999)).toBe(true);
    expect(m.verifyStaffFileToken(t, bound, SECRET, 2001)).toBe(false);
    expect(m.verifyStaffFileToken(t, { ...bound, filename: 'b.bin' }, SECRET, 1999)).toBe(false);
    expect(m.verifyLockedFileToken(t, bound, SECRET, 1999)).toBe(false);
    expect(m.verifyDownloadToken(t, bound, SECRET, 1999)).toBe(false);
    const owner = m.signLockedFileToken({ ...bound, exp: 2000 }, SECRET);
    expect(m.verifyStaffFileToken(owner, bound, SECRET, 1999)).toBe(false);
  });
});
