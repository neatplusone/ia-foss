import { describe, expect, it } from 'vitest';
import {
  captureHref,
  captureTime,
  dayHeading,
  dayLabel,
  placePopup,
  snapshotCount,
  statusNote,
  statusTone,
} from './wayback-day';
import { buildCalendar } from './wayback-views';
import type { CdxRow } from './api';

function row(p: Partial<CdxRow> & { timestamp: string }): CdxRow {
  return {
    urlkey: 'test,example-archive)/',
    original: 'https://example-archive.test/',
    mimetype: 'text/html',
    statuscode: '200',
    digest: 'D',
    length: '100',
    simhash: '-',
    sha256: '-',
    source: '-',
    size: '-',
    ...p,
  };
}

describe('captures of one day (buildCalendar)', () => {
  it('lists every capture of a UTC day, earliest first, with its own status', () => {
    const cal = buildCalendar([
      row({ timestamp: '20250228234106', statuscode: '301' }),
      row({ timestamp: '20250228233959' }),
      row({ timestamp: '20250228234013', statuscode: '-' }),
      row({ timestamp: '20250301000000', statuscode: '404' }),
    ]);
    const y = cal.years[0]!;
    const feb28 = y.days.get('02-28')!;
    expect(feb28.count).toBe(3);
    expect(feb28.captures).toEqual([
      { ts14: '20250228233959', statuscode: '200' },
      { ts14: '20250228234013', statuscode: '-' },
      { ts14: '20250228234106', statuscode: '301' },
    ]);
    expect(feb28.ts14).toBe('20250228234106');
  });

  it('splits at midnight UTC, not at any local midnight', () => {
    const cal = buildCalendar([row({ timestamp: '20261118235959' }), row({ timestamp: '20261119000000' })]);
    const y = cal.years[0]!;
    expect(y.days.get('11-18')!.captures.map((c) => c.ts14)).toEqual(['20261118235959']);
    expect(y.days.get('11-19')!.captures.map((c) => c.ts14)).toEqual(['20261119000000']);
  });

  it('keeps the same day of different years apart, and counts match the list', () => {
    const cal = buildCalendar([
      row({ timestamp: '20250101120000' }),
      row({ timestamp: '20260101120000' }),
      row({ timestamp: '20260101130000' }),
      row({ timestamp: 'garbage' }),
    ]);
    expect(cal.years.find((y) => y.year === 2025)!.days.get('01-01')!.captures).toHaveLength(1);
    const d = cal.years.find((y) => y.year === 2026)!.days.get('01-01')!;
    expect(d.captures).toHaveLength(2);
    expect(d.count).toBe(d.captures.length);
  });
});

describe('popup text', () => {
  it('prints the heading in capitals, US order', () => {
    expect(dayHeading('2026-11-18')).toBe('NOVEMBER 18, 2026');
    expect(dayHeading('2025-02-28')).toBe('FEBRUARY 28, 2025');
    expect(dayHeading('2024-01-05')).toBe('JANUARY 5, 2024');
  });
  it('hands back what it cannot read', () => {
    expect(dayHeading('2026-13-01')).toBe('2026-13-01');
    expect(dayHeading('nope')).toBe('nope');
  });
  it('pluralises the snapshot count', () => {
    expect(snapshotCount(1)).toBe('1 snapshot');
    expect(snapshotCount(3)).toBe('3 snapshots');
    expect(snapshotCount(0)).toBe('0 snapshots');
    expect(snapshotCount(1204)).toBe('1,204 snapshots');
  });
  it('labels a day for screen readers', () => {
    expect(dayLabel('2026-11-18', 3)).toBe('18 November 2026, 3 snapshots');
    expect(dayLabel('2026-03-01', 1)).toBe('1 March 2026, 1 snapshot');
  });
  it('formats a capture time as 24-hour UTC', () => {
    expect(captureTime('20250228233959')).toBe('23:39:59');
    expect(captureTime('20250228000005')).toBe('00:00:05');
    expect(captureTime('20250228130000')).toBe('13:00:00');
    expect(captureTime('2025')).toBe('2025');
  });
});

describe('captureHref', () => {
  it('links to /web/<14 digits>/<url>, leaving ordinary addresses readable', () => {
    expect(captureHref('20261118101112', 'litter.minoa.cat')).toBe('/web/20261118101112/litter.minoa.cat');
    expect(captureHref('20261118101112', 'example.com/a/b.html')).toBe('/web/20261118101112/example.com/a/b.html');
    expect(captureHref('20261118101112', 'example.com:8080/a;b=c,d@e')).toBe(
      '/web/20261118101112/example.com:8080/a;b=c,d@e',
    );
  });
  it('keeps the captured page’s query string inside the path', () => {
    expect(captureHref('20261118101112', 'example.com/search?q=a&page=2')).toBe(
      '/web/20261118101112/example.com/search%3Fq=a&page=2',
    );
  });
  it('escapes fragments, percent signs and spaces', () => {
    expect(captureHref('20261118101112', 'example.com/a b#top')).toBe('/web/20261118101112/example.com/a%20b%23top');
    expect(captureHref('20261118101112', 'example.com/100%/x%20y')).toBe(
      '/web/20261118101112/example.com/100%25/x%2520y',
    );
    expect(captureHref('20261118101112', 'example.com/a\tb\nc')).toBe('/web/20261118101112/example.com/a%09b%0Ac');
  });
  it('survives the page decoding each path segment once', () => {
    const url = 'example.com/été/100%/x%20y?q=a b&r=1#frag';
    const href = captureHref('20261118101112', url);
    const back = new URL(href, 'http://h').pathname
      .split('/')
      .slice(3)
      .map((s) => decodeURIComponent(s))
      .join('/');
    expect(back).toBe(url);
    expect(new URL(href, 'http://h').search).toBe('');
    expect(new URL(href, 'http://h').hash).toBe('');
  });
});

describe('status marker', () => {
  it('follows the calendar colours', () => {
    expect(statusTone('200')).toBe('ok');
    expect(statusTone('302')).toBe('redir');
    expect(statusTone('404')).toBe('notfound');
    expect(statusTone('503')).toBe('error');
    expect(statusTone('-')).toBe('rev');
    expect(statusTone('')).toBe('rev');
  });
  it('says nothing for an ordinary capture and names the rest', () => {
    expect(statusNote('200')).toBeNull();
    expect(statusNote('301')).toBe('redirect (301)');
    expect(statusNote('404')).toBe('not found (404)');
    expect(statusNote('500')).toBe('server error (500)');
    expect(statusNote('-')).toBe('unchanged since an earlier capture');
  });
});

describe('placePopup', () => {
  const vp = { width: 1200, height: 800 };
  const pop = { width: 200, height: 150 };
  const day = (left: number, top: number) => ({ left, top, width: 30, height: 24 });

  it('sits below the day, centred, arrow in the middle', () => {
    const p = placePopup(day(500, 300), pop, vp);
    expect(p.side).toBe('below');
    expect(p.left).toBe(-85); // (30 - 200) / 2
    expect(p.arrowLeft).toBe(100);
  });
  it('flips above when it does not fit below and there is more room above', () => {
    const p = placePopup(day(500, 700), pop, vp);
    expect(p.side).toBe('above');
    expect(p.maxHeight).toBe(700 - 10 - 8);
  });
  it('stays below when neither side fits but below has more room', () => {
    const p = placePopup(day(500, 60), { width: 200, height: 900 }, { width: 1200, height: 300 });
    expect(p.side).toBe('below');
    expect(p.maxHeight).toBe(300 - 84 - 10 - 8);
  });
  it('never offers less than the minimum height', () => {
    expect(placePopup(day(500, 40), pop, { width: 1200, height: 100 }).maxHeight).toBe(120);
  });
  it('shifts right at the left edge and keeps the arrow on the day', () => {
    const p = placePopup(day(4, 300), pop, vp);
    expect(p.left).toBe(4); // popup's left edge at the 8px margin
    expect(p.arrowLeft).toBe(14); // day centre (19) - popup left (8) = 11, held off the corner
  });
  it('shifts left at the right edge and keeps the arrow on the day', () => {
    const p = placePopup(day(1150, 300), pop, vp);
    expect(1150 + p.left + pop.width).toBe(1200 - 8);
    expect(p.arrowLeft).toBe(1165 - (1150 + p.left));
  });
  it('fits a phone-width viewport', () => {
    const phone = { width: 360, height: 640 };
    for (const x of [0, 40, 165, 300, 330]) {
      const p = placePopup(day(x, 200), { width: 240, height: 150 }, phone);
      expect(x + p.left).toBeGreaterThanOrEqual(8);
      expect(x + p.left + 240).toBeLessThanOrEqual(352);
      expect(p.arrowLeft).toBeGreaterThanOrEqual(14);
      expect(p.arrowLeft).toBeLessThanOrEqual(226);
    }
  });
  it('pins a popup wider than the viewport to the left margin', () => {
    expect(placePopup(day(100, 200), { width: 400, height: 150 }, { width: 320, height: 640 }).left).toBe(-92);
  });
});
