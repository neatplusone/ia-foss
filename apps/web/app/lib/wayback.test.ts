import { describe, expect, it } from 'vitest';
import {
  isReplayModifier,
  nearestCapture,
  padTimestamp14,
  parseTimestampSegment,
  ts14ToEpoch,
  waybackReplayPath,
} from './wayback';
import { browsePath, parseBrowse } from './wayback';

const row = (timestamp: string) => ({ timestamp, original: 'http://example.test/' });

describe('padTimestamp14', () => {
  it('floors a partial timestamp to the lowest VALID instant (month/day = 01)', () => {
    expect(padTimestamp14('2023')).toBe('20230101000000');
    expect(padTimestamp14('202306')).toBe('20230601000000');
    expect(padTimestamp14('20230615')).toBe('20230615000000');
    expect(padTimestamp14('2023061512')).toBe('20230615120000');
  });

  it('passes a full 14-digit timestamp through unchanged', () => {
    expect(padTimestamp14('20230615123456')).toBe('20230615123456');
  });

  it('strips non-digits and never yields an impossible date', () => {
    expect(padTimestamp14('2023-06')).toBe('20230601000000');
    // The old padEnd(14,"0") produced 20230000000000 (month/day 00) — never this.
    expect(padTimestamp14('2023')).not.toContain('0000000000');
  });
});

describe('parseTimestampSegment', () => {
  it('parses a bare timestamp (no modifier)', () => {
    expect(parseTimestampSegment('20230101000000')).toEqual({
      timestamp: '20230101000000',
      modifier: '',
    });
  });

  it('splits a replay modifier suffix from the timestamp', () => {
    expect(parseTimestampSegment('20230101000000id_')).toEqual({
      timestamp: '20230101000000',
      modifier: 'id_',
    });
    // Previously a modifier suffix failed the ^\d{1,14}$ snapshot test and the whole
    // segment was mistaken for a capture list.
    expect(parseTimestampSegment('20230615if_')?.modifier).toBe('if_');
    for (const mod of ['im_', 'js_', 'cs_', 'oe_'] as const) {
      expect(parseTimestampSegment(`2023${mod}`)?.modifier).toBe(mod);
    }
  });

  it('keeps a partial timestamp verbatim for nearest-match', () => {
    expect(parseTimestampSegment('2023')).toEqual({ timestamp: '2023', modifier: '' });
  });

  it('treats * as the capture-list form', () => {
    expect(parseTimestampSegment('*')).toEqual({ timestamp: '*', modifier: '' });
  });

  it('returns null for a non-timestamp segment (e.g. a bare URL)', () => {
    expect(parseTimestampSegment('http:')).toBeNull();
    expect(parseTimestampSegment('20230101xx_')).toBeNull();
  });
});

describe('waybackReplayPath / isReplayModifier', () => {
  it('builds /web/{ts}{mod}/{url}', () => {
    expect(waybackReplayPath('20230101000000', 'http://example.test/')).toBe(
      '/web/20230101000000/http://example.test/',
    );
    expect(waybackReplayPath('20230101000000', 'http://example.test/img.png', 'im_')).toBe(
      '/web/20230101000000im_/http://example.test/img.png',
    );
  });

  it('round-trips with parseTimestampSegment', () => {
    const path = waybackReplayPath('20230101000000', 'http://x/', 'id_');
    const seg = path.split('/')[2]; // /web/{seg}/...
    expect(parseTimestampSegment(seg)).toEqual({ timestamp: '20230101000000', modifier: 'id_' });
  });

  it('recognizes only the defined modifiers', () => {
    expect(isReplayModifier('id_')).toBe(true);
    expect(isReplayModifier('')).toBe(false);
    expect(isReplayModifier('zz_')).toBe(false);
  });
});

describe('ts14ToEpoch', () => {
  it('reads timestamps as UTC', () => {
    expect(ts14ToEpoch('20230101000000')).toBe(Date.UTC(2023, 0, 1, 0, 0, 0));
    expect(ts14ToEpoch('20230615123456')).toBe(Date.UTC(2023, 5, 15, 12, 34, 56));
  });
});

describe('nearestCapture', () => {
  it('returns null for an empty set', () => {
    expect(nearestCapture('20230101000000', [])).toBeNull();
  });

  it('prefers an exact match', () => {
    const rows = [row('20230101000000'), row('20230601120000'), row('20231231235959')];
    expect(nearestCapture('20230601120000', rows)?.timestamp).toBe('20230601120000');
  });

  it('uses true epoch distance across a field boundary (not numeric distance)', () => {
    // desired = midnight 2024-01-01. The 1-second-earlier capture (across the year
    // boundary) is nearer in TIME than the 30-second-later one — but its NUMERIC value
    // is ~88.6M away, so the old Number(ts) distance wrongly picked the later capture.
    const earlier = row('20231231235959'); // 1s before target
    const later = row('20240101000030'); // 30s after target
    expect(nearestCapture('20240101000000', [earlier, later])?.timestamp).toBe('20231231235959');
  });

  it('resolves equidistant ties to the earlier capture', () => {
    const before = row('20230101110000'); // 1h before 12:00
    const after = row('20230101130000'); // 1h after 12:00
    // Try both orderings so the result is order-independent.
    expect(nearestCapture('20230101120000', [before, after])?.timestamp).toBe('20230101110000');
    expect(nearestCapture('20230101120000', [after, before])?.timestamp).toBe('20230101110000');
  });

  it('expands a partial desired timestamp before resolving nearest', () => {
    // desired "2023" → 2023-01-01T00:00:00. The 5-minute capture beats the next-day one.
    const near = row('20230101000500');
    const nextDay = row('20230102000000');
    expect(nearestCapture('2023', [nextDay, near])?.timestamp).toBe('20230101000500');
  });
});

describe('browse addresses (archive.org scheme)', () => {
  it('builds each view', () => {
    expect(browsePath('calendar', 'example.com')).toBe('/web/*/example.com');
    expect(browsePath('calendar', 'example.com/a', 2005)).toBe('/web/20050000000000*/example.com/a');
    expect(browsePath('collections', 'example.com', 2005)).toBe(
      '/web/collections/20050000000000*/example.com',
    );
    expect(browsePath('changes', 'example.com/a')).toBe('/web/changes/example.com/a');
    expect(browsePath('sitemap', 'example.com')).toBe('/web/sitemap/example.com');
    expect(browsePath('summary', 'example.com')).toBe('/web/summary/example.com');
    expect(browsePath('urls', 'example.com')).toBe('/web/*/example.com/*');
  });
  it('parses them back', () => {
    expect(parseBrowse(['*', 'example.com'])).toEqual({ view: null, year: null, rest: ['example.com'] });
    expect(parseBrowse(['2005*', 'example.com', 'a'])).toEqual({
      view: 'calendar',
      year: 2005,
      rest: ['example.com', 'a'],
    });
    expect(parseBrowse(['20050000000000*', 'x.org'])?.year).toBe(2005);
    expect(parseBrowse(['collections', '20050000000000*', 'x.org'])).toEqual({
      view: 'collections',
      year: 2005,
      rest: ['x.org'],
    });
    expect(parseBrowse(['collections', '*', 'x.org'])?.rest).toEqual(['x.org']);
    expect(parseBrowse(['collections', 'x.org'])?.rest).toEqual(['x.org']);
    expect(parseBrowse(['changes', 'x.org', 'p'])).toEqual({ view: 'changes', year: null, rest: ['x.org', 'p'] });
    expect(parseBrowse(['sitemap', 'x.org'])?.view).toBe('sitemap');
  });
  it('leaves snapshots alone', () => {
    expect(parseBrowse(['20050101000000', 'x.org'])).toBeNull();
    expect(parseBrowse(['2005id_', 'x.org'])).toBeNull();
    expect(parseBrowse(['205*', 'x.org'])).toBeNull();
  });
});

describe('archivedQuery', () => {
  it('gives an archived address its query back', async () => {
    const { archivedQuery } = await import('./wayback');
    expect(archivedQuery({ sid: 'abc', activeSubMenuID: 'swine_details' }, false)).toBe(
      '?sid=abc&activeSubMenuID=swine_details',
    );
    expect(archivedQuery({ tag: ['a', 'b'], q: 'a b/c' }, false)).toBe('?tag=a&tag=b&q=a%20b/c');
    expect(archivedQuery({}, false)).toBe('');
    const { bareFlags } = await import('./wayback');
    expect(bareFlags('x.org/a.php?print=&page=2&end=')).toBe('x.org/a.php?print&page=2&end');
    expect(bareFlags('x.org/a=.php')).toBe('x.org/a=.php');
  });

  it('leaves this site’s own old ?view= alone, but not when the address has more', async () => {
    const { archivedQuery } = await import('./wayback');
    expect(archivedQuery({ view: 'changes' }, true)).toBe('');
    expect(archivedQuery({ view: 'print' }, false)).toBe('?view=print');
    expect(archivedQuery({ view: 'changes', id: '4' }, true)).toBe('?view=changes&id=4');
  });
});
