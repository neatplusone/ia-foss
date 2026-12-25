import { describe, expect, it } from 'vitest';
import { clash, foldersOf, moveFolder, moveIntoFolder, partProblem, treeRows, type TreeFile } from './file-tree';

const f = (name: string, over: Partial<TreeFile> = {}): TreeFile => ({ name, system: false, derived: false, ...over });
const files = [
  f('readme.txt'),
  f('tape_meta.xml', { system: true }),
  f('side a/01 intro.mp3'),
  f('side a/01 intro.png', { derived: true }),
  f('side a/live/02 song.mp3'),
  f('10.txt'),
  f('2.txt'),
];

describe('the file tree', () => {
  it('finds every folder, parents included, and the empty ones made on the page', () => {
    expect(foldersOf(files.map((x) => x.name), ['new/inner'])).toEqual(['new', 'new/inner', 'side a', 'side a/live']);
  });

  it('lists folders before files, in number order, and hides what a closed folder holds', () => {
    const open = treeRows(files, [], new Set());
    expect(open.map((r) => `${'  '.repeat(r.depth)}${r.kind === 'folder' ? `[${r.name}]` : r.name}`)).toEqual([
      '[side a]', '  [live]', '    02 song.mp3', '  01 intro.mp3', '  01 intro.png',
      '2.txt', '10.txt', 'readme.txt', 'tape_meta.xml',
    ]);
    const shut = treeRows(files, [], new Set(['side a']));
    expect(shut.map((r) => r.name)).toEqual(['side a', '2.txt', '10.txt', 'readme.txt', 'tape_meta.xml']);
    expect(shut[0]).toMatchObject({ kind: 'folder', files: 3, open: false });
  });
});

describe('moving', () => {
  it('moves a file into a folder or back to the top, and nowhere when it is there already', () => {
    expect(moveIntoFolder(f('readme.txt'), 'side a')).toEqual([{ from: 'readme.txt', to: 'side a/readme.txt' }]);
    expect(moveIntoFolder(f('side a/live/02 song.mp3'), '')).toEqual([{ from: 'side a/live/02 song.mp3', to: '02 song.mp3' }]);
    expect(moveIntoFolder(f('side a/01 intro.mp3'), 'side a')).toEqual([]);
  });

  it('never moves the item’s own files or a derived file by hand', () => {
    expect(moveIntoFolder(f('tape_meta.xml', { system: true }), 'x')).toEqual([]);
    expect(moveIntoFolder(f('a.png', { derived: true }), 'x')).toEqual([]);
  });

  it('renames a folder by renaming what is in it, and refuses to put a folder inside itself', () => {
    expect(moveFolder(files, 'side a', 'side one')).toEqual([
      { from: 'side a/01 intro.mp3', to: 'side one/01 intro.mp3' },
      { from: 'side a/live/02 song.mp3', to: 'side one/live/02 song.mp3' },
    ]);
    expect(moveFolder(files, 'side a', 'side a/live/side a')).toEqual([]);
    expect(moveFolder(files, 'side a', 'side a')).toEqual([]);
  });

  it('sees a name that is taken, but not one whose file is moving away in the same change', () => {
    expect(clash(files, [{ from: '2.txt', to: '10.txt' }])).toBe('10.txt');
    expect(clash(files, [{ from: '2.txt', to: 'x.txt' }, { from: '10.txt', to: 'x.txt' }])).toBe('x.txt');
    expect(clash(files, [{ from: '2.txt', to: 'side a/2.txt' }])).toBeNull();
  });
});

describe('names', () => {
  it('refuses what cannot be one part of a name', () => {
    for (const bad of ['', '  ', ' x', 'x ', 'a/b', 'a\\b', '.', '..', 'x_meta.xml', 'x_files.xml']) {
      expect(partProblem(bad), JSON.stringify(bad)).not.toBe('');
    }
    for (const good of ['x', 'XYZ 500 dienų [aB3dE5fG7hJ].webm', '.hidden', 'a.b.c']) expect(partProblem(good)).toBe('');
  });
});
