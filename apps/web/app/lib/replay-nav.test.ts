import { describe, expect, it } from 'vitest';
import { captureNearMonth, monthCounts, replayJumps } from './replay-nav';

const caps = ['20010825191931', '20011001004200', '20011018132607', '20020328000000', '20040609120000'].map(
  (t) => ({ t, o: 'http://example.com/' }),
);

describe('replayJumps', () => {
  it('finds neighbours, and the nearest capture in another month / year', () => {
    const j = replayJumps(caps, '20011018132607');
    expect(j.prev?.t).toBe('20011001004200');
    expect(j.next?.t).toBe('20020328000000');
    expect(j.prevMonth?.t).toBe('20010825191931');
    expect(j.nextMonth?.t).toBe('20020328000000');
    expect(j.prevYear).toBeNull();
    expect(j.nextYear?.t).toBe('20020328000000');
  });
  it('has nothing before the first or after the last capture', () => {
    const first = replayJumps(caps, caps[0]!.t);
    expect([first.prev, first.prevMonth, first.prevYear]).toEqual([null, null, null]);
    const last = replayJumps(caps, caps[4]!.t);
    expect([last.next, last.nextMonth, last.nextYear]).toEqual([null, null, null]);
    expect(last.prevYear?.t).toBe('20020328000000');
  });
  it('is empty for an unknown timestamp', () => {
    expect(replayJumps(caps, '19990101000000').prev).toBeNull();
  });
});

describe('timeline', () => {
  it('counts per month', () => {
    expect(monthCounts(caps).get('200110')).toBe(2);
  });
  it('opens a capture inside the clicked month when there is one', () => {
    expect(captureNearMonth(caps, 2001, 10)?.t).toBe('20011018132607');
  });
  it('otherwise opens the capture nearest in time', () => {
    expect(captureNearMonth(caps, 2003, 12)?.t).toBe('20040609120000');
    expect(captureNearMonth(caps, 1999, 1)?.t).toBe('20010825191931');
    expect(captureNearMonth([], 2001, 1)).toBeNull();
  });
});
