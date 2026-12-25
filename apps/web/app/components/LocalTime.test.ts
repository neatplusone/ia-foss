import { describe, expect, it } from 'vitest';
import { localStamp, stamp, toDate } from './LocalTime';

// Run as `TZ=Europe/Vilnius vitest run …` to check a reader two hours east of UTC; under any other
// zone (UTC in CI) the UTC cases still hold.
const vilnius = process.env.TZ === 'Europe/Vilnius';

describe('LocalTime', () => {
  it('reads the house UTC formats and RFC 3339 as the same moment', () => {
    const at = Date.UTC(2026, 11, 22, 17, 21);
    for (const s of ['2026-12-22 17:21', '2026-12-22 17:21 UTC', '2026-12-22T17:21:00Z', '2026-12-22T19:21:00+02:00']) {
      expect([s, toDate(s)?.getTime()]).toEqual([s, at]);
    }
    expect(toDate('')).toBeNull();
    expect(toDate('soon')).toBeNull();
    expect(toDate(null)).toBeNull();
  });

  it('writes UTC first (what the server sends), 24-hour, with or without seconds', () => {
    const d = new Date(Date.UTC(2026, 11, 22, 7, 5, 9));
    expect(stamp(d, true, false, false)).toBe('2026-12-22 07:05');
    expect(stamp(d, true, true, false)).toBe('2026-12-22 07:05:09');
    expect(stamp(d, true, true, true)).toBe('07:05:09');
  });

  it.runIf(vilnius)('in the reader’s zone: their time and zone; a time alone gets its date when not today', () => {
    const d = new Date(Date.UTC(2026, 11, 22, 17, 21));
    expect(localStamp(d, false, false)).toMatch(/^2026-12-22 19:21 (EET|GMT\+2)$/);
    const sameDay = new Date(Date.UTC(2026, 11, 22, 12));
    expect(localStamp(d, false, true, sameDay)).toMatch(/^19:21 (EET|GMT\+2)$/);
    const nextDay = new Date(Date.UTC(2026, 11, 23, 12));
    expect(localStamp(d, false, true, nextDay)).toMatch(/^2026-12-22 19:21 (EET|GMT\+2)$/);
    // Past midnight in Vilnius, still the evening before in UTC.
    expect(localStamp(new Date(Date.UTC(2026, 11, 22, 23, 30)), false, false)).toMatch(/^2026-12-23 01:30 /);
  });
});

describe('a reader whose zone is UTC', () => {
  it.runIf(process.env.TZ === 'UTC')('a time alone still gets its date when it is not today', () => {
    const d = new Date(Date.UTC(2026, 11, 22, 17, 21));
    expect(localStamp(d, false, true, new Date(Date.UTC(2026, 11, 22, 9)))).toBe('17:21 UTC');
    expect(localStamp(d, false, true, new Date(Date.UTC(2026, 11, 23, 9)))).toBe('2026-12-22 17:21 UTC');
  });
});

describe('LocalTime as the server sends it', () => {
  it('UTC text, the moment for machines, UTC on hover; nothing for no time', async () => {
    const { createElement } = await import('react');
    const { renderToString } = await import('react-dom/server');
    const { LocalTime } = await import('./LocalTime');
    const html = renderToString(createElement(LocalTime, { at: '2026-12-22 17:21' }));
    expect(html).toBe('<time dateTime="2026-12-22T17:21:00.000Z" title="2026-12-22 17:21 UTC">2026-12-22 17:21 UTC</time>');
    expect(renderToString(createElement(LocalTime, { at: null }))).toBe('');
  });
});
