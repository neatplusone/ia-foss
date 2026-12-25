import { validateHeaderValue } from 'node:http';
import { describe, expect, it } from 'vitest';
import { dispositionHeader } from './download.js';

describe('the download header that carries a file name', () => {
  it('is plain for an ASCII name', () => {
    expect(dispositionHeader('inline', 'dir/xyz500hd--aB3dE5fG7hJ.mp4')).toBe('inline; filename="xyz500hd--aB3dE5fG7hJ.mp4"');
  });

  it('can be sent for any name: letters outside ASCII, emoji, quotes, line breaks', () => {
    for (const name of ['XYZ 500 dienų [aB3dE5fG7hJ].webm', '🎄 Ziemassvētki.mp4', 'a"b\\c.txt', 'x\r\ny.txt', "it's (1)*.pdf", 'Мой Дорогой.mkv']) {
      const value = dispositionHeader('attachment', name);
      // Node refuses to send a header holding anything else; that was a 500 for these files.
      expect(() => validateHeaderValue('content-disposition', value), name).not.toThrow();
      expect(value, name).toMatch(/^attachment; filename="[\x20-\x7e]*"/);
      expect(value.slice(value.indexOf('filename="') + 10), name).not.toMatch(/^[^"]*[\\\r\n]/);
    }
    expect(dispositionHeader('inline', 'XYZ 500 dienų [aB3dE5fG7hJ].webm')).toBe(
      "inline; filename=\"XYZ 500 dien_ [aB3dE5fG7hJ].webm\"; filename*=UTF-8''XYZ%20500%20dien%C5%B3%20%5BaB3dE5fG7hJ%5D.webm",
    );
  });
});
