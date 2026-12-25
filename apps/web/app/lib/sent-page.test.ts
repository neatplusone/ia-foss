import { describe, expect, it } from 'vitest';
import type { CdxRow } from './api';
import { replayFrameSrc } from './api';
import { replayPath } from './replay-message';
import { MIN_SENT_PAGE, sentPageSize } from './replay-shell';
import { parseTimestampSegment } from './wayback';

function row(statuscode: string, size: string): CdxRow {
  return {
    urlkey: 'test,example,x)/', timestamp: '20230215191142', original: 'https://x.example.test/',
    mimetype: 'text/html', statuscode, digest: 'D', length: '100', simhash: '-', sha256: '-',
    source: 'backfill', size,
  };
}

describe('a redirect that also sent a page', () => {
  it('is a redirect with a page-sized body', () => {
    expect(sentPageSize(row('302', '36029'))).toBe(36029);
    expect(sentPageSize(row('301', String(MIN_SENT_PAGE)))).toBe(MIN_SENT_PAGE);
    expect(sentPageSize(row('302', '230'))).toBe(0); // a server's "moved" note
    expect(sentPageSize(row('200', '36029'))).toBe(0);
    expect(sentPageSize(row('304', '36029'))).toBe(0);
    expect(sentPageSize(row('-', '-'))).toBe(0);
  });

  it('is shown as sent at nr_, from the sent collection', () => {
    expect(parseTimestampSegment('20230215191142nr_')).toEqual({ timestamp: '20230215191142', modifier: 'nr_' });
    expect(replayFrameSrc('20230215191142', 'https://x.example.test/', true)).toMatch(/\/sent\/20230215191142mp_\/https:\/\/x\.example\.test\/$/);
    expect(replayFrameSrc('20230215191142', 'https://x.example.test/')).toMatch(/\/web\/20230215191142mp_\//);
    const at = { timestamp: '20230215191142', url: 'https://x.example.test/a' };
    expect(replayPath(at, true)).toBe('/web/20230215191142nr_/https://x.example.test/a');
    expect(replayPath(at)).toBe('/web/20230215191142/https://x.example.test/a');
  });
});
