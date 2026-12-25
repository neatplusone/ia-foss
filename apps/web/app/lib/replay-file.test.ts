import { describe, expect, it } from 'vitest';
import { fileName, isDownloadOnly } from './replay-shell';

const at = (mimetype: string, statuscode = '200') => ({ mimetype, statuscode });

describe('a capture that is a file browsers save', () => {
  it('is a successful answer of a type browsers do not show', () => {
    expect(isDownloadOnly(at('application/x-rar-compressed'))).toBe(true);
    expect(isDownloadOnly(at('video/x-msvideo'))).toBe(true); // .avi
    expect(isDownloadOnly(at('application/octet-stream'))).toBe(true);
    expect(isDownloadOnly(at('application/zip'))).toBe(true);
    expect(isDownloadOnly(at('application/x-msdownload'))).toBe(true);
    expect(isDownloadOnly(at('image/tiff'))).toBe(true);
    expect(isDownloadOnly(at('APPLICATION/ZIP; name=a.zip'))).toBe(true);
  });

  it('is not a page, a picture or anything else a browser shows', () => {
    for (const t of ['text/html', 'text/plain', 'application/xhtml+xml', 'application/pdf', 'image/png',
      'image/svg+xml', 'audio/mpeg', 'video/mp4', 'application/json', 'text/css']) {
      expect(isDownloadOnly(at(t)), t).toBe(false);
    }
  });

  it('is not guessed when the type or the answer says nothing', () => {
    expect(isDownloadOnly(at('unk'))).toBe(false);
    expect(isDownloadOnly(at('-'))).toBe(false);
    expect(isDownloadOnly(at('warc/revisit'))).toBe(false);
    expect(isDownloadOnly(at('application/zip', '302'))).toBe(false);
    expect(isDownloadOnly(at('application/zip', '404'))).toBe(false);
    expect(isDownloadOnly(at('application/zip', '-'))).toBe(false);
  });

  it('keeps the name it had', () => {
    expect(fileName('http://www.stormwatch.example:80/admin/fileGallery/GameWalkthrough.rar')).toBe('GameWalkthrough.rar');
    expect(fileName('http://x.test/a%20b.avi?dl=1')).toBe('a b.avi');
    expect(fileName('http://x.test/')).toBe('download');
  });
});
