import { describe, expect, it } from 'vitest';
import { addedFileConflict, fileNameProblem, foldersOfName, isBookkeepingFile, MAX_FILE_NAME } from './file-names.js';

describe('fileNameProblem', () => {
  it('accepts plain names and names in folders', () => {
    expect(fileNameProblem('a.txt')).toBeNull();
    expect(fileNameProblem('disc 1/track 01.flac')).toBeNull();
  });
  it('refuses empty, too long, slashes at the ends and doubled', () => {
    expect(fileNameProblem('')).not.toBeNull();
    expect(fileNameProblem('x'.repeat(MAX_FILE_NAME + 1))).not.toBeNull();
    expect(fileNameProblem('/a')).not.toBeNull();
    expect(fileNameProblem('a/')).not.toBeNull();
    expect(fileNameProblem('a//b')).not.toBeNull();
  });
  it('refuses dot folders, backslashes, control characters and spaces at the ends of a part', () => {
    expect(fileNameProblem('../x')).not.toBeNull();
    expect(fileNameProblem('a/./b')).not.toBeNull();
    expect(fileNameProblem('a\\b')).not.toBeNull();
    expect(fileNameProblem('a\nb')).not.toBeNull();
    expect(fileNameProblem(' a/b')).not.toBeNull();
    expect(fileNameProblem('a/b ')).not.toBeNull();
  });
  it('keeps the bookkeeping names for the archive', () => {
    expect(isBookkeepingFile('item_meta.xml')).toBe(true);
    expect(isBookkeepingFile('item_files.xml')).toBe(true);
    expect(fileNameProblem('x_meta.xml')).not.toBeNull();
    expect(fileNameProblem('meta.xml')).toBeNull();
  });
});

describe('addedFileConflict', () => {
  const none = { derived: false, isFolder: false, fileOnPath: null };
  it('allows a new name or an original’s', () => {
    expect(addedFileConflict('a.txt', none)).toBeNull();
  });
  it('refuses a copy the archive made, a folder’s name, and a file used as a folder', () => {
    expect(addedFileConflict('talk.png', { ...none, derived: true })).toMatch(/made by the archive/);
    expect(addedFileConflict('docs', { ...none, isFolder: true })).toMatch(/folder called “docs”/);
    expect(addedFileConflict('a.zip/b.txt', { ...none, fileOnPath: 'a.zip' })).toMatch(/“a.zip” is a file/);
  });
  it('lists the folders a name is in', () => {
    expect(foldersOfName('a/b/c.txt')).toEqual(['a', 'a/b']);
    expect(foldersOfName('c.txt')).toEqual([]);
  });
});
