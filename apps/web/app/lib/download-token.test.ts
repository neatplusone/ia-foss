import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyDownloadToken, verifyLockedFileToken } from '@ia-foss/core';
import { tokenForFile } from './download-token';

const SECRET = 's'.repeat(40);
const now = () => Math.floor(Date.now() / 1000);
const base = { locked: new Set<string>(), isOwner: false, restricted: false, signedIn: false };
const isOwnerToken = (t: string | undefined, file = 'a.pdf') =>
  Boolean(t) && verifyLockedFileToken(t!, { identifier: 'it', filename: file }, SECRET, now());

describe('which link a viewer gets for a file', () => {
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.IA_AUTH_SECRET;
    process.env.IA_AUTH_SECRET = SECRET;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.IA_AUTH_SECRET;
    else process.env.IA_AUTH_SECRET = before;
  });

  it('a public item needs no token', () => {
    expect(tokenForFile('it', 'a.pdf', { ...base, signedIn: true, isOwner: true })).toBeUndefined();
  });

  it('the owner of a private item gets an owner link for that exact file', () => {
    const t = tokenForFile('it', 'a.pdf', { ...base, signedIn: true, isOwner: true, ownerOfPrivate: true });
    expect(isOwnerToken(t)).toBe(true);
    expect(isOwnerToken(t, 'b.pdf')).toBe(false);
  });

  it('nobody else gets one for a private item, whatever else is true', () => {
    expect(
      tokenForFile('it', 'a.pdf', { ...base, signedIn: true, isOwner: false, ownerOfPrivate: true }),
    ).toBeUndefined();
    expect(tokenForFile('it', 'a.pdf', { ...base, ownerOfPrivate: true })).toBeUndefined();
  });

  it('a locked file: owner link for the owner, nothing for others', () => {
    const locked = new Set(['a.pdf']);
    expect(isOwnerToken(tokenForFile('it', 'a.pdf', { ...base, locked, signedIn: true, isOwner: true }))).toBe(true);
    expect(tokenForFile('it', 'a.pdf', { ...base, locked, signedIn: true })).toBeUndefined();
  });

  it('a sign-in-only item: a sign-in link for any signed-in viewer, not an owner link', () => {
    const t = tokenForFile('it', 'a.pdf', { ...base, restricted: true, signedIn: true });
    expect(t && verifyDownloadToken(t, { identifier: 'it', filename: 'a.pdf' }, SECRET, now())).toBe(true);
    expect(isOwnerToken(t)).toBe(false);
    expect(tokenForFile('it', 'a.pdf', { ...base, restricted: true })).toBeUndefined();
  });
});
