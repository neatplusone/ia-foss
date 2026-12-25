import { describe, expect, it } from 'vitest';
import {
  addedName,
  addVerdict,
  enqueue,
  filesFromEntries,
  filesFromInput,
  sizeText,
  type EntryLike,
  type ListedFile,
  type Pending,
} from './add-files';

const file = (name: string, extra: Partial<ListedFile> = {}): ListedFile => ({ name, system: false, derived: false, ...extra });
const items: ListedFile[] = [
  file('item_meta.xml', { system: true }),
  file('talk.mp3'),
  file('talk.png', { derived: true }),
  file('secret.pdf', { downloadLocked: true }),
  file('disc 1/01.flac'),
];

describe('addedName', () => {
  it('puts a file in the folder it was added to, keeping a dropped folder’s inner path', () => {
    expect(addedName('', 'a.txt')).toBe('a.txt');
    expect(addedName('disc 1', 'a.txt')).toBe('disc 1/a.txt');
    expect(addedName('', 'photos/2019/a.jpg')).toBe('photos/2019/a.jpg');
    expect(addedName('x', 'photos\\a.jpg')).toBe('x/photos/a.jpg');
    expect(addedName('', '/photos//a.jpg')).toBe('photos/a.jpg');
  });
});

describe('addVerdict', () => {
  it('a new name is a new file, in a new or existing folder', () => {
    expect(addVerdict('notes.txt', items)).toEqual({ kind: 'new' });
    expect(addVerdict('disc 1/02.flac', items)).toEqual({ kind: 'new' });
    expect(addVerdict('disc 2/01.flac', items)).toEqual({ kind: 'new' });
  });
  it('an original of the same name is replaced, and a locked one says it stays locked', () => {
    expect(addVerdict('talk.mp3', items)).toEqual({ kind: 'replaces', locked: false });
    expect(addVerdict('secret.pdf', items)).toEqual({ kind: 'replaces', locked: true });
  });
  it('a file the archive made, and its own bookkeeping files, are never replaced', () => {
    expect(addVerdict('talk.png', items).kind).toBe('refused');
    expect(addVerdict('item_meta.xml', items).kind).toBe('refused');
    expect(addVerdict('other_files.xml', items).kind).toBe('refused');
  });
  it('a file and a folder cannot share a name, including folders made on the page', () => {
    expect(addVerdict('disc 1', items).kind).toBe('refused');
    expect(addVerdict('talk.mp3/a.txt', items).kind).toBe('refused');
    expect(addVerdict('new folder', items, ['new folder']).kind).toBe('refused');
    expect(addVerdict('new folder/a.txt', items, ['new folder'])).toEqual({ kind: 'new' });
  });
  it('refuses names the archive does not take', () => {
    expect(addVerdict('', items).kind).toBe('refused');
    expect(addVerdict('../x', items).kind).toBe('refused');
    expect(addVerdict(' a.txt', items).kind).toBe('refused');
    expect(addVerdict('x'.repeat(1025), items).kind).toBe('refused');
  });
});

describe('enqueue', () => {
  const p = (id: number, name: string, status: Pending['status'] = 'waiting'): Pending => ({
    id,
    name,
    status,
    progress: 0,
    file: new File(['x'], name.split('/').pop()!),
  });
  it('a later file for the same name takes the place of a waiting or failed one', () => {
    const q = enqueue([p(1, 'a'), p(2, 'b', 'failed')], [p(3, 'a'), p(4, 'b')]);
    expect(q.map((x) => x.id)).toEqual([3, 4]);
  });
  it('leaves a file on its way alone, and clears files already added', () => {
    const q = enqueue([p(1, 'a', 'sending'), p(2, 'b', 'done')], [p(3, 'a')]);
    expect(q.map((x) => x.id)).toEqual([1, 3]);
  });
  it('two chosen at once for one name: the later one', () => {
    expect(enqueue([], [p(1, 'a'), p(2, 'b'), p(3, 'a')]).map((x) => x.id)).toEqual([2, 3]);
  });
});

describe('reading chosen and dropped files', () => {
  it('a folder chooser names files from the chosen folder down', () => {
    const a = new File(['1'], 'a.jpg');
    Object.defineProperty(a, 'webkitRelativePath', { value: 'photos/2019/a.jpg' });
    const b = new File(['2'], 'b.txt');
    const list = [a, b] as unknown as FileList;
    expect(filesFromInput(list).map((c) => c.path)).toEqual(['photos/2019/a.jpg', 'b.txt']);
    expect(filesFromInput(null)).toEqual([]);
  });

  it('a dropped folder is read in batches, all the way down', async () => {
    const leaf = (name: string): EntryLike => ({
      isFile: true,
      isDirectory: false,
      name,
      file: (ok) => ok(new File([name], name)),
    });
    const dir = (name: string, batches: EntryLike[][]): EntryLike => ({
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        const left = [...batches, []];
        return { readEntries: (ok) => ok(left.shift() ?? []) };
      },
    });
    const dropped = [dir('album', [[leaf('01.flac'), dir('scans', [[leaf('front.jpg')]])], [leaf('02.flac')]]), leaf('notes.txt')];
    const got = await filesFromEntries(dropped);
    expect(got.map((c) => c.path)).toEqual(['album/01.flac', 'album/scans/front.jpg', 'album/02.flac', 'notes.txt']);
  });
});

describe('sizeText', () => {
  it('reads as people write sizes', () => {
    expect(sizeText(12)).toBe('12 B');
    expect(sizeText(1536)).toBe('1.5 KB');
    expect(sizeText(1.5 * 1024 ** 3)).toBe('1.5 GB');
  });
});
