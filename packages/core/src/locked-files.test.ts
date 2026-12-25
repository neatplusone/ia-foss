import { describe, expect, it } from 'vitest';
import { effectivelyLockedNames, nameSuggestsMadeFrom, type LockCandidateFile } from './download-token.js';

const orig = (name: string): LockCandidateFile => ({ name, source: 'original' });
const made = (name: string, original?: string): LockCandidateFile =>
  original === undefined ? { name, source: 'derivative' } : { name, source: 'derivative', original };
const closed = (value: string | string[] | undefined, files: LockCandidateFile[]): string[] =>
  [...effectivelyLockedNames(value, files)].sort();

describe('effectivelyLockedNames', () => {
  it('nothing listed: nothing is locked, whatever the files', () => {
    expect(closed(undefined, [orig('a.webm'), made('a.mp4', 'a.webm'), made('__ia_thumb.jpg')])).toEqual([]);
    expect(closed([], [made('a.mp4')])).toEqual([]);
    expect(closed([''], [made('a.mp4')])).toEqual([]);
  });

  it('a listed name is locked even with no file list, or when the file is not in it', () => {
    expect([...effectivelyLockedNames('a.webm', undefined)]).toEqual(['a.webm']);
    expect(closed(['a.webm', 'gone.bin'], [])).toEqual(['a.webm', 'gone.bin']);
  });

  it('recorded parent: a copy of a locked file is locked, whatever it is called', () => {
    expect(
      closed('talk.webm', [orig('talk.webm'), made('web-copy.mp4', 'talk.webm'), made('other.mp4', 'other.webm'), orig('other.webm')]),
    ).toEqual(['talk.webm', 'web-copy.mp4']);
  });

  it('recorded parent: a copy of a copy of a locked file is locked, in any list order', () => {
    const files = [made('c.gif', 'b.mp4'), made('b.mp4', 'a.webm'), orig('a.webm')];
    expect(closed('a.webm', files)).toEqual(['a.webm', 'b.mp4', 'c.gif']);
    expect(closed('a.webm', [...files].reverse())).toEqual(['a.webm', 'b.mp4', 'c.gif']);
  });

  it('recorded parent that is NOT locked wins over a similar name', () => {
    // talk.png was made from talk.jpg (open), not from the locked talk.webm.
    expect(closed('talk.webm', [orig('talk.webm'), orig('talk.jpg'), made('talk.png', 'talk.jpg')])).toEqual([
      'talk.webm',
    ]);
  });

  it('a recorded parent that is gone from the list falls back to the name', () => {
    expect(closed('talk.webm', [made('talk.mp4', 'deleted.webm')])).toEqual(['talk.mp4', 'talk.webm']);
    // …unless the missing parent is itself a listed name.
    expect(closed('deleted.webm', [made('copy.mp4', 'deleted.webm')])).toEqual(['copy.mp4', 'deleted.webm']);
  });

  it('a file recorded as made from itself does not loop or lock', () => {
    expect(closed('a.webm', [made('b.mp4', 'b.mp4')])).toEqual(['a.webm']);
  });

  it('no recorded parent: the name decides, for derivatives only', () => {
    const files = [
      orig('talk.webm'),
      made('talk.mp4'),
      made('talk.ia.mp4'),
      made('talk.ogv'),
      made('talk.png'),
      made('talk_thumb.jpg'),
      made('talk_512kb.mp4'),
      made('talk.webm.txt'),
      made('item.thumbs/talk_000001.jpg'),
      made('item.thumbs/talk_000031.jpg'),
      // not made from talk.webm:
      made('talking.mp4'),
      made('talk2.mp4'),
      made('other.mp4'),
      made('item.thumbs/other_000001.jpg'),
      made('item.thumbs/talking_000001.jpg'),
    ];
    expect(closed('talk.webm', files)).toEqual(
      [
        'talk.webm',
        'talk.mp4',
        'talk.ia.mp4',
        'talk.ogv',
        'talk.png',
        'talk_thumb.jpg',
        'talk_512kb.mp4',
        'talk.webm.txt',
        'item.thumbs/talk_000001.jpg',
        'item.thumbs/talk_000031.jpg',
      ].sort(),
    );
  });

  it('an ORIGINAL with a similar name is never locked by the name rule', () => {
    const files = [
      orig('talk.webm'),
      orig('talk.mp4'),
      orig('talk.txt'),
      orig('talk_thumb.jpg'),
      orig('item.thumbs/talk_000001.jpg'),
      { name: 'talk.srt' }, // no source recorded: treated as given by someone, not made
    ];
    expect(closed('talk.webm', files)).toEqual(['talk.webm']);
    // The owner can still lock it by listing it.
    expect(closed(['talk.webm', 'talk.mp4'], files)).toEqual(['talk.mp4', 'talk.webm']);
  });

  it('folders: a copy is matched in the locked file’s own folder; stills in any .thumbs folder', () => {
    const files = [
      made('day1/talk.mp4'),
      made('talk.mp4'),
      made('day2/talk.mp4'),
      made('item.thumbs/talk_000001.jpg'),
      made('day1/item.thumbs/talk_000002.jpg'),
      made('a/b/Item.THUMBS/talk_000003.png'),
      made('stills/talk_000004.jpg'), // not a .thumbs folder
      made('item.thumbs/talk_cover.jpg'), // not a numbered frame
    ];
    expect(closed('day1/talk.webm', files)).toEqual(
      [
        'day1/talk.webm',
        'day1/talk.mp4',
        'item.thumbs/talk_000001.jpg',
        'day1/item.thumbs/talk_000002.jpg',
        'a/b/Item.THUMBS/talk_000003.png',
      ].sort(),
    );
  });

  it('names are case-sensitive, like the lock list', () => {
    const files = [made('Talk.mp4'), made('talk.mp4'), made('item.thumbs/TALK_000001.jpg')];
    expect(closed('talk.webm', files)).toEqual(['talk.mp4', 'talk.webm']);
    expect(closed('Talk.webm', files)).toEqual(['Talk.mp4', 'Talk.webm']);
  });

  it('a locked file with several dots or none', () => {
    expect(closed('a.b.mkv', [made('a.b.mp4'), made('a.b.ia.mp4'), made('a.mp4'), made('a.c.mp4')])).toEqual([
      'a.b.ia.mp4',
      'a.b.mkv',
      'a.b.mp4',
    ]);
    expect(closed('README', [made('README.txt'), made('README_djvu.txt'), made('READMETOO.txt')])).toEqual([
      'README',
      'README.txt',
      'README_djvu.txt',
    ]);
  });

  describe('item-wide made files (__ia_thumb.jpg, __ia_fulltext.txt)', () => {
    it('made from a locked file: locked', () => {
      expect(closed('cover.png', [orig('cover.png'), made('__ia_thumb.jpg', 'cover.png')])).toEqual([
        '__ia_thumb.jpg',
        'cover.png',
      ]);
    });
    it('made from an open file: open, even when another file is locked', () => {
      expect(
        closed('secret.pdf', [orig('secret.pdf'), orig('cover.png'), made('__ia_thumb.jpg', 'cover.png')]),
      ).toEqual(['secret.pdf']);
    });
    it('made, parent unknown, and the item has a locked file: locked', () => {
      expect(closed('secret.pdf', [orig('secret.pdf'), made('__ia_thumb.jpg'), made('__ia_fulltext.txt')])).toEqual([
        '__ia_fulltext.txt',
        '__ia_thumb.jpg',
        'secret.pdf',
      ]);
    });
    it('given as an original (uploaded or imported as such): open', () => {
      expect(closed('secret.pdf', [orig('secret.pdf'), orig('__ia_thumb.jpg')])).toEqual(['secret.pdf']);
    });
  });
});

describe('nameSuggestsMadeFrom', () => {
  it('never matches the file itself, and needs a separator after the base name', () => {
    expect(nameSuggestsMadeFrom('a.webm', 'a.webm')).toBe(false);
    expect(nameSuggestsMadeFrom('ab.mp4', 'a.webm')).toBe(false);
    expect(nameSuggestsMadeFrom('a.mp4', 'a.webm')).toBe(true);
    expect(nameSuggestsMadeFrom('a_x.mp4', 'a.webm')).toBe(true);
  });
});
