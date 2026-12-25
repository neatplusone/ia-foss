import { describe, expect, it } from 'vitest';
import { parseReaderAddress, readerAddress } from './reader-address';

describe('the book reader place in the address', () => {
  it('reads archive.org leaf addresses', () => {
    expect(parseReaderAddress('/details/example-book/page/n15/mode/2up')).toEqual({
      base: '/details/example-book',
      page: 16,
      spread: 2,
    });
    expect(parseReaderAddress('/details/x/page/n0/mode/1up')).toEqual({ base: '/details/x', page: 1, spread: 1 });
  });

  it('reads a bare item address and partial ones', () => {
    expect(parseReaderAddress('/details/x')).toEqual({ base: '/details/x' });
    expect(parseReaderAddress('/details/x/')).toEqual({ base: '/details/x' });
    expect(parseReaderAddress('/details/x/page/7')).toEqual({ base: '/details/x', page: 7 });
    expect(parseReaderAddress('/details/x/mode/2up')).toEqual({ base: '/details/x', spread: 2 });
    expect(parseReaderAddress('/details/x/page/n3/mode/thumb')).toEqual({ base: '/details/x', page: 4 });
  });

  it('leaves other addresses alone', () => {
    expect(parseReaderAddress('/details/x/edit')).toBeNull();
    expect(parseReaderAddress('/details/x/page/nope')).toBeNull();
    expect(parseReaderAddress('/search')).toBeNull();
  });

  it('writes the address archive.org writes', () => {
    expect(readerAddress('/details/x', 16, 2)).toBe('/details/x/page/n15/mode/2up');
    expect(readerAddress('/details/x', 1, 1)).toBe('/details/x/page/n0/mode/1up');
    const at = parseReaderAddress(readerAddress('/details/x', 9, 1));
    expect(at).toEqual({ base: '/details/x', page: 9, spread: 1 });
  });
});
