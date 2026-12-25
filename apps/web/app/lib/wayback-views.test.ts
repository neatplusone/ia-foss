import { describe, expect, it } from 'vitest';
import {
  buildCalendar,
  buildChangesGrid,
  buildDiffOptions,
  buildSiteTree,
  buildSummary,
  buildUrlIndex,
  distanceFromBaseline,
  hammingHex,
  HAMMING_UNKNOWN,
} from './wayback-views';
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

describe('buildCalendar', () => {
  it('groups captures of one URL by year and UTC day, newest-first ts per day', () => {
    const cal = buildCalendar([
      row({ timestamp: '20260102030405' }),
      row({ timestamp: '20260102235959' }), // same day, later
      row({ timestamp: '20260304050607' }),
      row({ timestamp: '20250601000000' }),
    ]);
    expect(cal.total).toBe(4);
    expect(cal.first).toBe('20250601000000');
    expect(cal.last).toBe('20260304050607');
    expect(cal.years.map((y) => y.year)).toEqual([2025, 2026]); // ascending

    const y2026 = cal.years.find((y) => y.year === 2026)!;
    expect(y2026.total).toBe(3);
    const jan2 = y2026.days.get('01-02')!;
    expect(jan2.count).toBe(2);
    expect(jan2.ts14).toBe('20260102235959'); // the later capture that day
    expect(jan2.date).toBe('2026-01-02');
    expect(y2026.days.get('03-04')!.count).toBe(1);
  });

  it('carries the representative (latest) capture status for each day', () => {
    const cal = buildCalendar([
      row({ timestamp: '20260102030405', statuscode: '200' }),
      row({ timestamp: '20260102235959', statuscode: '301' }), // later that day wins
      row({ timestamp: '20260304050607', statuscode: '-' }), // revisit
    ]);
    const y = cal.years.find((yy) => yy.year === 2026)!;
    expect(y.days.get('01-02')!.statuscode).toBe('301');
    expect(y.days.get('03-04')!.statuscode).toBe('-');
  });

  it('ignores malformed timestamps and returns an empty calendar for none', () => {
    expect(buildCalendar([]).years).toEqual([]);
    const cal = buildCalendar([row({ timestamp: 'nope' }), row({ timestamp: '2026' })]);
    expect(cal.total).toBe(0);
    expect(cal.years).toEqual([]);
  });
});

describe('buildUrlIndex', () => {
  const prefix: CdxRow[] = [
    row({ urlkey: 'test,example-archive)/', original: 'https://example-archive.test/', timestamp: '20260102030405' }),
    row({ urlkey: 'test,example-archive)/', original: 'https://example-archive.test/', timestamp: '20260304050607', mimetype: 'warc/revisit', statuscode: '-' }),
    row({ urlkey: 'test,example-archive)/page2.html', original: 'https://example-archive.test/page2.html', timestamp: '20260102030405', mimetype: 'text/html', statuscode: '200' }),
    row({ urlkey: 'test,example-archive)/image.png', original: 'https://example-archive.test/image.png', timestamp: '20260102030405', mimetype: 'image/png', statuscode: '200' }),
  ];

  it('collapses to one row per distinct URL (urlkey ascending) with span + content stats', () => {
    const idx = buildUrlIndex(prefix);
    // Default order = URL (urlkey) ascending, like archive.org.
    expect(idx.map((g) => g.urlkey)).toEqual([
      'test,example-archive)/',
      'test,example-archive)/image.png',
      'test,example-archive)/page2.html',
    ]);
    const root = idx[0]!;
    expect(root.captures).toBe(2);
    expect(root.first).toBe('20260102030405'); // From
    expect(root.last).toBe('20260304050607'); // To
    // Both captures share digest 'D' (the revisit re-points the same content) → 1 unique, 1 dup.
    expect(root.uniques).toBe(1);
    expect(root.duplicates).toBe(1);
    // latest row was a revisit → summary keeps the real (200/text/html), not the revisit.
    expect(root.statuscode).toBe('200');
    expect(root.mimetype).toBe('text/html');
  });

  it('counts changed content as distinct uniques', () => {
    const idx = buildUrlIndex([
      row({ urlkey: 'k)/a', original: 'https://k/a', timestamp: '20260101000000', digest: 'AAA' }),
      row({ urlkey: 'k)/a', original: 'https://k/a', timestamp: '20260102000000', digest: 'BBB' }),
      row({ urlkey: 'k)/a', original: 'https://k/a', timestamp: '20260103000000', digest: 'AAA' }),
    ]);
    const g = idx[0]!;
    expect(g.captures).toBe(3);
    expect(g.uniques).toBe(2); // AAA, BBB
    expect(g.duplicates).toBe(1); // the repeat of AAA
  });

  it('skips malformed-timestamp rows', () => {
    expect(buildUrlIndex([row({ timestamp: 'x' })])).toEqual([]);
  });
});

describe('buildSummary', () => {
  const rows: CdxRow[] = [
    row({ urlkey: 'k)/', original: 'https://k/', timestamp: '20250101000000', mimetype: 'text/html', statuscode: '200' }),
    row({ urlkey: 'k)/', original: 'https://k/', timestamp: '20260101000000', mimetype: 'warc/revisit', statuscode: '-' }),
    row({ urlkey: 'k)/a.css', original: 'https://k/a.css', timestamp: '20260101000000', mimetype: 'text/css', statuscode: '200' }),
    row({ urlkey: 'k)/x.html', original: 'https://k/x.html', timestamp: '20260101000000', mimetype: 'text/html', statuscode: '404' }),
  ];

  it('rolls up totals, distinct URLs, and MIME/status/year breakdowns', () => {
    const s = buildSummary(rows);
    expect(s.captures).toBe(4);
    expect(s.urls).toBe(3);
    expect(s.first).toBe('20250101000000');
    expect(s.last).toBe('20260101000000');
    // text/html twice (the revisit is bucketed separately as 'revisit').
    expect(s.byMime.find((m) => m.label === 'text/html')?.count).toBe(2);
    expect(s.byMime.find((m) => m.label === 'revisit')?.count).toBe(1);
    // Unique-URL column: text/html is served by 2 distinct URLs (k)/ and k)/x.html).
    expect(s.byMime.find((m) => m.label === 'text/html')?.urls).toBe(2);
    expect(s.byMime.find((m) => m.label === 'text/css')?.urls).toBe(1);
    expect(s.byMime.find((m) => m.label === 'revisit')?.urls).toBe(1);
    expect(s.byStatus.find((m) => m.label === '404')?.count).toBe(1);
    expect(s.byStatus.find((m) => m.label === 'revisit')?.count).toBe(1);
    expect(s.byYear).toEqual([
      { label: '2025', count: 1 },
      { label: '2026', count: 3 },
    ]);
  });
});

describe('hammingHex', () => {
  it('is 0 for identical simhashes', () => {
    expect(hammingHex('f1815586251cda51', 'f1815586251cda51')).toBe(0);
    expect(hammingHex('0000000000000000', '0000000000000000')).toBe(0);
  });

  it('counts one differing bit as distance 1', () => {
    expect(hammingHex('0000000000000000', '0000000000000001')).toBe(1);
    expect(hammingHex('0000000000000001', '0000000000000000')).toBe(1);
  });

  it('counts every bit when all 64 differ', () => {
    expect(hammingHex('ffffffffffffffff', '0000000000000000')).toBe(64);
  });

  it('returns the unknown sentinel for a "-" or non-hex simhash, without throwing', () => {
    expect(hammingHex('-', 'f1815586251cda51')).toBe(HAMMING_UNKNOWN);
    expect(hammingHex('f1815586251cda51', '-')).toBe(HAMMING_UNKNOWN);
    expect(hammingHex('-', '-')).toBe(HAMMING_UNKNOWN);
    expect(hammingHex('zzzz', '0000000000000000')).toBe(HAMMING_UNKNOWN);
    expect(HAMMING_UNKNOWN).toBe(-1);
  });
});

describe('buildChangesGrid', () => {
  it('groups by year/day, scores variation per capture, and totals changes', () => {
    const grid = buildChangesGrid([
      // first capture overall (earliest) → variation 0 ("new")
      row({ timestamp: '20250601000000', simhash: '0000000000000000' }),
      // 0x0 → 0x3 : two bits set → variation 2
      row({ timestamp: '20260102000000', simhash: '0000000000000003' }),
      // same day, same content as previous → variation 0
      row({ timestamp: '20260102235959', simhash: '0000000000000003' }),
      // 0x3 → 0xf : 0b0011 ^ 0b1111 = 0b1100 → variation 2
      row({ timestamp: '20260304050607', simhash: '000000000000000f' }),
    ]);

    // Years newest-first.
    expect(grid.years.map((y) => y.year)).toEqual([2026, 2025]);
    // Changes = captures whose content differs from the previous one (variation > 0): the two 0x3/0xf.
    expect(grid.total).toBe(2);
    expect(grid.minVariation).toBe(0); // the 2025 "new" day
    expect(grid.maxVariation).toBe(2);

    const y2025 = grid.years.find((y) => y.year === 2025)!;
    expect(y2025.days.get('06-01')!.captures[0]!.variation).toBe(0); // first capture = new

    const y2026 = grid.years.find((y) => y.year === 2026)!;
    const jan2 = y2026.days.get('01-02')!;
    expect(jan2.captures.length).toBe(2);
    expect(jan2.captures[0]!.variation).toBe(2); // changed vs the 2025 capture
    expect(jan2.captures[1]!.variation).toBe(0); // re-observed, unchanged
    expect(jan2.rep.variation).toBe(2); // the day's biggest change colours the cell
    expect(jan2.date).toBe('2026-01-02');
    expect(y2026.days.get('03-04')!.rep.variation).toBe(2);
  });

  it('treats a non-text ("-") simhash as no measurable change', () => {
    const grid = buildChangesGrid([
      row({ timestamp: '20260101000000', simhash: '0000000000000000' }),
      row({ timestamp: '20260102000000', simhash: '-' }), // unknown vs prev → 0
      row({ timestamp: '20260103000000', simhash: '0000000000000001' }), // unknown prev → 0
    ]);
    expect(grid.total).toBe(0);
    expect(grid.maxVariation).toBe(0);
  });

  it('is empty for no valid captures', () => {
    expect(buildChangesGrid([]).years).toEqual([]);
    expect(buildChangesGrid([row({ timestamp: 'nope' })]).total).toBe(0);
  });
});

describe('distanceFromBaseline', () => {
  it('is the Hamming distance from the chosen baseline, or the unknown sentinel', () => {
    expect(distanceFromBaseline({ simhash: '0000000000000000' }, '000000000000000f')).toBe(4);
    expect(distanceFromBaseline({ simhash: '000000000000000f' }, '000000000000000f')).toBe(0);
    expect(distanceFromBaseline({ simhash: '-' }, '000000000000000f')).toBe(HAMMING_UNKNOWN);
  });
});

describe('buildSiteTree', () => {
  it('nests captured URLs by path with subtree roll-up counts', () => {
    const tree = buildSiteTree([
      row({ urlkey: 'k)/', original: 'https://k/', timestamp: '20260101000000' }),
      row({ urlkey: 'k)/', original: 'https://k/', timestamp: '20260102000000' }),
      row({ urlkey: 'k)/img/logo.png', original: 'https://k/img/logo.png', timestamp: '20260101000000' }),
      row({ urlkey: 'k)/img/icon.png', original: 'https://k/img/icon.png', timestamp: '20260101000000' }),
    ]);
    expect(tree.subtreeCaptures).toBe(4);
    expect(tree.captures).toBe(2); // the host root "/" has 2 captures
    const img = tree.children.find((c) => c.segment === 'img')!;
    expect(img.subtreeCaptures).toBe(2);
    expect(img.children.map((c) => c.segment).sort()).toEqual(['icon.png', 'logo.png']);
    expect(img.captures).toBe(0); // "img" is a folder, no capture at exactly /img
  });
});

describe('buildDiffOptions', () => {
  it('builds ascending, de-duplicated Year/Month/label options from capture rows', () => {
    const opts = buildDiffOptions([
      row({ timestamp: '20260304050607' }),
      row({ timestamp: '20260102030405' }),
      row({ timestamp: '20250601000000' }),
    ]);
    expect(opts.map((o) => o.ts14)).toEqual([
      '20250601000000',
      '20260102030405',
      '20260304050607',
    ]); // ascending
    const jan = opts.find((o) => o.ts14 === '20260102030405')!;
    expect(jan.year).toBe(2026);
    expect(jan.month).toBe(1);
    expect(jan.label).toBe('2026-01-02 03:04:05'); // YYYY-MM-DD HH:MM:SS, 24h UTC
  });

  it('drops malformed timestamps and collapses duplicate timestamps to one option', () => {
    const opts = buildDiffOptions([
      row({ timestamp: '20260102030405' }),
      row({ timestamp: '20260102030405' }), // same instant, second capture — one option
      row({ timestamp: '2026' }), // malformed (not 14 digits)
      row({ timestamp: 'notts' }),
    ]);
    expect(opts).toHaveLength(1);
    expect(opts[0]!.ts14).toBe('20260102030405');
  });

  it('returns an empty list when no rows have valid timestamps', () => {
    expect(buildDiffOptions([row({ timestamp: 'x' })])).toEqual([]);
  });
});
