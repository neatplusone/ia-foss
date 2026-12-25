import { describe, expect, it } from 'vitest';
import { MAX_PICTURE_BYTES, parseStoredPicture, sniffPicture, toStoredPicture } from './picture';

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9]);
const WEBP = Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP'), 1]);

describe('profile pictures', () => {
  it('recognises the three accepted formats by their bytes', () => {
    expect(sniffPicture(JPEG)).toBe('image/jpeg');
    expect(sniffPicture(PNG)).toBe('image/png');
    expect(sniffPicture(WEBP)).toBe('image/webp');
  });

  it('refuses everything else, whatever it claims to be', () => {
    for (const text of ['<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', '<html>', 'GIF89a', '']) {
      expect(sniffPicture(Buffer.from(text))).toBeNull();
    }
  });

  it('round-trips a stored picture', () => {
    const back = parseStoredPicture(toStoredPicture('image/png', PNG));
    expect(back?.type).toBe('image/png');
    expect(Array.from(back!.bytes)).toEqual(Array.from(PNG));
  });

  it('never returns a stored value that is not one of our pictures', () => {
    const html = Buffer.from('<script>alert(1)</script>').toString('base64');
    expect(parseStoredPicture(null)).toBeNull();
    expect(parseStoredPicture('https://elsewhere.example/a.png')).toBeNull();
    expect(parseStoredPicture(`data:text/html;base64,${html}`)).toBeNull();
    expect(parseStoredPicture(`data:image/svg+xml;base64,${html}`)).toBeNull();
    // claims PNG, is not
    expect(parseStoredPicture(`data:image/png;base64,${html}`)).toBeNull();
    // claims PNG, is JPEG
    expect(parseStoredPicture(`data:image/png;base64,${Buffer.from(JPEG).toString('base64')}`)).toBeNull();
    expect(parseStoredPicture(`data:image/png;base64,${'A'.repeat(5_000_000)}`)).toBeNull();
    const big = new Uint8Array(MAX_PICTURE_BYTES + 1);
    big.set(JPEG);
    expect(parseStoredPicture(toStoredPicture('image/jpeg', big))).toBeNull();
  });
});
