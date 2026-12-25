import { describe, expect, it } from 'vitest';
import { contentTypeForFilename } from './mime.js';

describe('contentTypeForFilename', () => {
  it('maps common archive extensions to their media type', () => {
    expect(contentTypeForFilename('the-time-machine.pdf')).toBe('application/pdf');
    expect(contentTypeForFilename('blue-marble.JPG')).toBe('image/jpeg'); // case-insensitive
    expect(contentTypeForFilename('scan.jp2')).toBe('image/jp2');
    expect(contentTypeForFilename('track.mp3')).toBe('audio/mpeg');
    expect(contentTypeForFilename('clip.webm')).toBe('video/webm');
    expect(contentTypeForFilename('item.torrent')).toBe('application/x-bittorrent');
  });

  it('uses the last extension and the basename only', () => {
    expect(contentTypeForFilename('sub/dir/report.final.pdf')).toBe('application/pdf');
    // A dot in a directory segment must not be read as the file extension.
    expect(contentTypeForFilename('v1.2/data')).toBe('application/octet-stream');
  });

  it('falls back to octet-stream for unknown, missing, or edge-case extensions', () => {
    expect(contentTypeForFilename('mystery.xyz')).toBe('application/octet-stream');
    expect(contentTypeForFilename('README')).toBe('application/octet-stream');
    expect(contentTypeForFilename('.gitignore')).toBe('application/octet-stream'); // dotfile, no ext
    expect(contentTypeForFilename('trailing.')).toBe('application/octet-stream');
  });
});
