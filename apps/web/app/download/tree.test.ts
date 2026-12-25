import { describe, expect, it } from 'vitest';
import {
  fileSourceSummary,
  folderView,
  formatSize,
  formatSourceSummary,
  parentDirectoryHref,
  pathCrumbs,
  theaterMode,
  type FlatFile,
} from './tree';

/** A small item: two originals at the root, two derivatives in nested folders. */
const FILES: FlatFile[] = [
  { name: 'cover.jpg', size: '2048', format: 'JPEG', source: 'original', mtime: '1700000000' },
  { name: 'book_01.mp3', size: '5242880', format: 'VBR MP3', source: 'original' },
  { name: 'derivatives/book_01.ogg', size: '4194304', format: 'Ogg Vorbis', source: 'derivative' },
  { name: 'derivatives/thumbs/thumb.jpg', size: '1024', format: 'JPEG Thumb', source: 'derivative' },
];

describe('folderView — tree building + navigation', () => {
  it('splits flat names with "/" into nested folders at the root', () => {
    const v = folderView(FILES, []);
    expect(v.found).toBe(true);
    // Root has one subfolder (derivatives) and two files (book_01.mp3, cover.jpg), folder first.
    expect(v.folders.map((f) => f.name)).toEqual(['derivatives']);
    expect(v.files.map((f) => f.name)).toEqual(['book_01.mp3', 'cover.jpg']);
  });

  it('counts files and sizes recursively for a subfolder', () => {
    const v = folderView(FILES, []);
    const derivatives = v.folders[0]!;
    // derivatives/book_01.ogg + derivatives/thumbs/thumb.jpg = 2 files, 4194304 + 1024 bytes.
    expect(derivatives.fileCount).toBe(2);
    expect(derivatives.size).toBe(4194304 + 1024);
    expect(derivatives.path).toEqual(['derivatives']);
  });

  it('lists files at a nested path and surfaces its deeper folder', () => {
    const v = folderView(FILES, ['derivatives']);
    expect(v.found).toBe(true);
    expect(v.folders.map((f) => f.name)).toEqual(['thumbs']);
    expect(v.files.map((f) => f.name)).toEqual(['book_01.ogg']);
    // The file keeps its FULL path (for the download URL) while showing only the leaf name.
    expect(v.files[0]!.path).toBe('derivatives/book_01.ogg');
    expect(v.files[0]!.source).toBe('derivative');
  });

  it('resolves the deepest folder with just its one file', () => {
    const v = folderView(FILES, ['derivatives', 'thumbs']);
    expect(v.found).toBe(true);
    expect(v.folders).toEqual([]);
    expect(v.files.map((f) => f.path)).toEqual(['derivatives/thumbs/thumb.jpg']);
    expect(v.fileCount).toBe(1);
    expect(v.totalSize).toBe(1024);
  });

  it('totals the whole item at the root', () => {
    const v = folderView(FILES, []);
    expect(v.fileCount).toBe(4);
    expect(v.totalSize).toBe(2048 + 5242880 + 4194304 + 1024);
  });

  it('returns found:false for a path that is not a folder', () => {
    expect(folderView(FILES, ['nope']).found).toBe(false);
    expect(folderView(FILES, ['derivatives', 'ghost']).found).toBe(false);
    // A file name is NOT a navigable folder.
    expect(folderView(FILES, ['cover.jpg']).found).toBe(false);
  });

  it('does not treat ".." as an escape — it is just an unmatched folder name', () => {
    expect(folderView(FILES, ['..']).found).toBe(false);
    expect(folderView(FILES, ['derivatives', '..']).found).toBe(false);
  });

  it('handles an empty file list honestly', () => {
    const v = folderView([], []);
    expect(v.found).toBe(true);
    expect(v.folders).toEqual([]);
    expect(v.files).toEqual([]);
    expect(v.fileCount).toBe(0);
    expect(v.totalSize).toBe(0);
  });

  it('ignores empty and trailing segments in a name', () => {
    const v = folderView([{ name: 'a//b/', size: '10' }], ['a']);
    expect(v.found).toBe(true);
    expect(v.files.map((f) => f.name)).toEqual(['b']);
  });
});

describe('pathCrumbs — clickable path trail', () => {
  it('leads with the title (→ details) then Files (Root) and one crumb per folder', () => {
    const crumbs = pathCrumbs('my-item', 'My Item', ['derivatives', 'thumbs']);
    expect(crumbs).toEqual([
      { label: 'My Item', href: '/details/my-item', current: false },
      { label: 'Files (Root)', href: '/download/my-item', current: false },
      { label: 'derivatives', href: '/download/my-item/derivatives', current: false },
      { label: 'thumbs', href: '/download/my-item/derivatives/thumbs', current: true },
    ]);
  });

  it('marks Files (Root) as current at the item root (title stays a link)', () => {
    const crumbs = pathCrumbs('id', 'Title', []);
    expect(crumbs).toEqual([
      { label: 'Title', href: '/details/id', current: false },
      { label: 'Files (Root)', href: '/download/id', current: true },
    ]);
  });

  it('percent-encodes the identifier and each folder segment in hrefs', () => {
    const crumbs = pathCrumbs('a b/c', 'Title', ['sub dir']);
    expect(crumbs[0]!.href).toBe('/details/a%20b%2Fc');
    expect(crumbs[1]!.href).toBe('/download/a%20b%2Fc');
    expect(crumbs[2]!.href).toBe('/download/a%20b%2Fc/sub%20dir');
    // Only the last crumb (the current folder) is non-clickable.
    expect(crumbs.map((c) => c.current)).toEqual([false, false, true]);
  });
});

describe('parentDirectoryHref — the "Go to parent directory" target', () => {
  it('points at the item /details page when at the files root', () => {
    expect(parentDirectoryHref('my-item', [])).toBe('/details/my-item');
  });

  it('climbs one level from a one-deep folder back to the files root', () => {
    expect(parentDirectoryHref('my-item', ['derivatives'])).toBe('/download/my-item');
  });

  it('climbs one level from a deep folder to its parent folder', () => {
    expect(parentDirectoryHref('my-item', ['derivatives', 'thumbs'])).toBe(
      '/download/my-item/derivatives',
    );
  });

  it('percent-encodes the identifier and surviving parent segments', () => {
    expect(parentDirectoryHref('a b', [])).toBe('/details/a%20b');
    expect(parentDirectoryHref('a b', ['x', 'y'])).toBe('/download/a%20b/x');
  });
});

describe('theaterMode — which body the details theater shows', () => {
  it('is "player" when the item has an audio playlist (wins over everything)', () => {
    expect(theaterMode(true, false, 0)).toBe('player');
    expect(theaterMode(true, true, 5)).toBe('player');
  });

  it('is "preview" when there is an inline preview and no player', () => {
    expect(theaterMode(false, true, 3)).toBe('preview');
  });

  it('is "no-preview" when the item has files but none are previewable', () => {
    expect(theaterMode(false, false, 1)).toBe('no-preview');
    expect(theaterMode(false, false, 42)).toBe('no-preview');
  });

  it('is "empty" only when the item has no files at all', () => {
    expect(theaterMode(false, false, 0)).toBe('empty');
  });
});

describe('fileSourceSummary + formatSourceSummary — original vs derivative tally', () => {
  it('counts derivatives by source and treats everything else (incl. missing) as original', () => {
    // FILES = 2 originals (cover.jpg, book_01.mp3) + 2 derivatives (the two under derivatives/).
    expect(fileSourceSummary(FILES)).toEqual({ total: 4, original: 2, derivative: 2 });
    // A missing source counts as original.
    expect(fileSourceSummary([{ name: 'a.txt', size: '1' }])).toEqual({
      total: 1,
      original: 1,
      derivative: 0,
    });
  });

  it('formats both buckets when present, with correct pluralization', () => {
    expect(formatSourceSummary({ total: 4, original: 3, derivative: 1 })).toBe(
      '4 files · 3 original · 1 derivative',
    );
    expect(formatSourceSummary({ total: 1, original: 1, derivative: 0 })).toBe('1 file · 1 original');
  });

  it('omits a zero bucket (all-originals reads "N files · N original")', () => {
    expect(formatSourceSummary({ total: 3, original: 3, derivative: 0 })).toBe('3 files · 3 original');
    expect(formatSourceSummary({ total: 2, original: 0, derivative: 2 })).toBe('2 files · 2 derivative');
  });

  it('is empty for an item with no files', () => {
    expect(formatSourceSummary(fileSourceSummary([]))).toBe('');
  });
});

describe('formatSize', () => {
  it('formats bytes in archive.org-style terse units', () => {
    expect(formatSize(0)).toBe('');
    expect(formatSize(512)).toBe('512.0B');
    expect(formatSize(1024)).toBe('1.0K');
    expect(formatSize(1536)).toBe('1.5K');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0M');
  });

  it('keeps one decimal however large the number (archive.org: 695.4M, 17.4G, 2.1G, 23.8M)', () => {
    expect(formatSize(150 * 1024 * 1024)).toBe('150.0M');
    expect(formatSize(Math.round(695.4 * 1024 * 1024))).toBe('695.4M');
    expect(formatSize(Math.round(23.8 * 1024 * 1024))).toBe('23.8M');
    expect(formatSize(Math.round(17.4 * 1024 ** 3))).toBe('17.4G');
    expect(formatSize(Math.round(2.1 * 1024 ** 3))).toBe('2.1G');
  });

  it('never prints 1024 of a unit: it moves up to the next one', () => {
    expect(formatSize(1024 * 1024 - 1)).toBe('1.0M');
    expect(formatSize(1023)).toBe('1023.0B');
  });

  it('returns empty for non-finite or non-positive input', () => {
    expect(formatSize(NaN)).toBe('');
    expect(formatSize(-10)).toBe('');
  });
});

describe('folder dates', () => {
  const dated: FlatFile[] = [
    { name: 'a/one.txt', size: '1', mtime: '1701561600' },
    { name: 'a/deep/two.txt', size: '1', mtime: '1701734400' },
    { name: 'a/three.txt', size: '1' },
    { name: 'b/four.txt', size: '1' },
  ];

  it('a folder carries the newest date of anything beneath it', () => {
    const view = folderView(dated, []);
    expect(view.folders.find((f) => f.name === 'a')!.mtime).toBe('1701734400');
  });

  it('a folder whose files have no date has none', () => {
    const view = folderView(dated, []);
    expect(view.folders.find((f) => f.name === 'b')!.mtime).toBeUndefined();
  });
});

describe('a listed file with no size (a generated catalog file)', () => {
  it('has size 0 in the tree, which prints as nothing so the listing shows a dash', () => {
    const view = folderView(
      [
        { name: 'a.bin', size: '2048', source: 'original' },
        { name: 'item_files.xml', format: 'Metadata', mtime: '1700000000', source: 'metadata' },
      ],
      [],
    );
    const xml = view.files.find((f) => f.name === 'item_files.xml')!;
    expect(xml.size).toBe(0);
    expect(formatSize(xml.size)).toBe('');
    expect(view.totalSize).toBe(2048);
  });
});
