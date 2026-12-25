import { beforeAll, describe, expect, it } from 'vitest';
import { verifyDownloadToken, verifyLockedFileToken } from '@ia-foss/core';
import { lockedFilesOf, tokenForFile } from './download-token';
import { pickImages } from './preview';
import { pickVideoTracks } from '../details/[identifier]/video';

const SECRET = 'k'.repeat(40);
const now = () => Math.floor(Date.now() / 1000);
const locked = new Set(['secret.bin']);
const bound = (filename: string) => ({ identifier: 'item', filename });

beforeAll(() => {
  process.env.IA_AUTH_SECRET = SECRET;
});

describe('lockedFilesOf', () => {
  it('reads a scalar, a list, or nothing', () => {
    expect([...lockedFilesOf({ 'locked-file': 'a.bin' })]).toEqual(['a.bin']);
    expect([...lockedFilesOf({ 'locked-file': ['a.bin', 'b/c.bin'] })]).toEqual(['a.bin', 'b/c.bin']);
    expect(lockedFilesOf({}).size).toBe(0);
    expect(lockedFilesOf(undefined).size).toBe(0);
  });
});

describe('tokenForFile', () => {
  it('locked file: only the owner gets a token, and it is a locked-scope token', () => {
    for (const ctx of [
      { isOwner: false, restricted: false, signedIn: false },
      { isOwner: false, restricted: true, signedIn: true },
    ]) {
      expect(tokenForFile('item', 'secret.bin', { locked, ...ctx })).toBeUndefined();
    }
    const t = tokenForFile('item', 'secret.bin', {
      locked,
      isOwner: true,
      restricted: false,
      signedIn: true,
    })!;
    expect(verifyLockedFileToken(t, bound('secret.bin'), SECRET, now())).toBe(true);
    expect(verifyDownloadToken(t, bound('secret.bin'), SECRET, now())).toBe(false);
  });

  it('unlocked file: the ordinary token for signed-in viewers of a login-gated item, else none', () => {
    const base = { locked, isOwner: false };
    expect(tokenForFile('item', 'open.bin', { ...base, restricted: false, signedIn: true })).toBeUndefined();
    expect(tokenForFile('item', 'open.bin', { ...base, restricted: true, signedIn: false })).toBeUndefined();
    const t = tokenForFile('item', 'open.bin', { ...base, restricted: true, signedIn: true })!;
    expect(verifyDownloadToken(t, bound('open.bin'), SECRET, now())).toBe(true);
    expect(verifyLockedFileToken(t, bound('open.bin'), SECRET, now())).toBe(false);
  });
});

/**
 * A lock covers what was made from the locked file. These follow the item page's own steps:
 * `lockedFilesOf(md, files)` → drop the closed files for a visitor → build the player / picture list.
 */
describe('a lock covers the files made from the locked file', () => {
  const md = { 'locked-file': ['talk.webm', 'cover.png'] };
  const files = [
    { name: 'talk.webm', source: 'original' as const },
    { name: 'talk.mp4', source: 'derivative' as const, original: 'talk.webm', format: 'h.264' },
    { name: 'talk.ia.mp4', source: 'derivative' as const, format: 'h.264 IA' }, // imported, no lineage
    { name: 'item.thumbs/talk_000001.jpg', source: 'derivative' as const, format: 'Thumbnail' },
    { name: 'cover.png', source: 'original' as const },
    { name: '__ia_thumb.jpg', source: 'derivative' as const, original: 'cover.png' },
    { name: 'open.webm', source: 'original' as const },
    { name: 'open.mp4', source: 'derivative' as const, original: 'open.webm', format: 'h.264' },
    { name: 'item.thumbs/open_000001.jpg', source: 'derivative' as const, format: 'Thumbnail' },
    { name: 'talk.txt', source: 'original' as const }, // an original with a similar name stays open
  ];
  const closed = lockedFilesOf(md, files);
  const shownTo = (isOwner: boolean) => files.filter((f) => isOwner || !closed.has(f.name));
  const namesIn = (tracks: { name: string; sources: { name: string }[]; poster?: string }[]) =>
    tracks.flatMap((t) => [t.name, ...t.sources.map((s) => s.name), ...(t.poster ? [t.poster] : [])]);

  it('with the file list: the listed names and everything made from them', () => {
    expect([...closed].sort()).toEqual(
      ['__ia_thumb.jpg', 'cover.png', 'item.thumbs/talk_000001.jpg', 'talk.ia.mp4', 'talk.mp4', 'talk.webm'].sort(),
    );
    // Without it: only what the owner listed (what the lock editor toggles).
    expect([...lockedFilesOf(md)].sort()).toEqual(['cover.png', 'talk.webm']);
    expect(lockedFilesOf({}, files).size).toBe(0);
  });

  it('a visitor: the player, the posters and the picture list carry none of them', () => {
    const visible = shownTo(false);
    expect(visible.map((f) => f.name)).toEqual([
      'open.webm',
      'open.mp4',
      'item.thumbs/open_000001.jpg',
      'talk.txt',
    ]);
    const tracks = pickVideoTracks(visible);
    expect(tracks.map((t) => t.name)).toEqual(['open.webm']);
    for (const name of namesIn(tracks)) expect(closed.has(name)).toBe(false);
    expect(pickImages(visible).map((f) => f.name)).toEqual(['item.thumbs/open_000001.jpg']);
  });

  it('a visitor gets no link token for a made copy, signed in or not', () => {
    for (const name of ['talk.mp4', 'talk.ia.mp4', 'item.thumbs/talk_000001.jpg', '__ia_thumb.jpg']) {
      for (const ctx of [
        { isOwner: false, restricted: false, signedIn: false },
        { isOwner: false, restricted: true, signedIn: true },
      ]) {
        expect(tokenForFile('item', name, { locked: closed, ...ctx })).toBeUndefined();
      }
    }
  });

  it('the owner: everything is listed and played, each made copy with its own owner link', () => {
    const visible = shownTo(true);
    expect(visible).toHaveLength(files.length);
    const tracks = pickVideoTracks(visible);
    const talk = tracks.find((t) => t.name === 'talk.webm')!;
    expect(talk.sources.map((s) => s.name)).toEqual(['talk.mp4', 'talk.ia.mp4', 'talk.webm']);
    expect(talk.poster).toBe('item.thumbs/talk_000001.jpg');
    const ctx = { locked: closed, isOwner: true, restricted: false, signedIn: true };
    for (const name of [...talk.sources.map((s) => s.name), talk.poster!, '__ia_thumb.jpg']) {
      const t = tokenForFile('item', name, ctx)!;
      expect([name, verifyLockedFileToken(t, bound(name), SECRET, now())]).toEqual([name, true]);
      // Bound to that one file: it does not open the original or a sibling copy.
      expect(verifyLockedFileToken(t, bound('other.mp4'), SECRET, now())).toBe(false);
    }
    // An open file needs no token, for the owner either.
    expect(tokenForFile('item', 'open.mp4', ctx)).toBeUndefined();
  });
});
