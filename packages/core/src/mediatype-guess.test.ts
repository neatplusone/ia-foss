import { describe, expect, it } from 'vitest';
import { guessMediatype, kindOfFileName } from './mediatype-guess.js';

describe('guessMediatype', () => {
  it('files a mostly-video item with video, whatever else comes with it', () => {
    expect(
      guessMediatype([
        { name: 'a/clip.mp4', size: 900_000_000n },
        { name: 'a/clip.info.json', size: 40_000n },
        { name: 'a/clip.jpg', size: 80_000n },
        { name: 'a/clip.description', size: 2_000n },
      ]),
    ).toBe('movies');
  });
  it('stays data when no kind holds half of the bytes', () => {
    expect(guessMediatype([{ name: 'dump.zip', size: 600 }, { name: 'cover.jpg', size: 400 }])).toBe('data');
  });
  it('stays data with no files, or only empty ones', () => {
    expect(guessMediatype([])).toBe('data');
    expect(guessMediatype([{ name: 'x.mp4', size: 0 }])).toBe('data');
  });
  it('picks the kind with the most bytes and ignores the catalog files', () => {
    expect(
      guessMediatype([
        { name: 'a.flac', size: 700 },
        { name: 'b.png', size: 300 },
        { name: 'x_meta.xml', size: 5000 },
      ]),
    ).toBe('audio');
    expect(guessMediatype([{ name: 'book.PDF', size: 10 }])).toBe('texts');
  });
  it('settles a tie the same way whatever the order of the files', () => {
    const a = { name: 'a.mp3', size: 50 };
    const b = { name: 'b.mp4', size: 50 };
    expect(guessMediatype([a, b])).toBe('movies');
    expect(guessMediatype([b, a])).toBe('movies');
  });
  it('reads the kind from the last part of the name only', () => {
    expect(kindOfFileName('v1.mp4/notes')).toBeNull();
    expect(kindOfFileName('.mp4')).toBeNull();
    expect(kindOfFileName('dir/Photo.JPEG')).toBe('image');
    expect(kindOfFileName('crawl-00001.warc.gz')).toBe('web');
    expect(kindOfFileName('site.WARC')).toBe('web');
    expect(kindOfFileName('page.wacz')).toBe('web');
    expect(kindOfFileName('backup.tar.gz')).toBeNull();
  });
});
