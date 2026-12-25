import { describe, expect, it } from 'vitest';
import { visitorAddress } from './items-fetch';

const h = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });

describe('which visitor a request is for', () => {
  it('prefers the address the edge proxy reported', () => {
    expect(
      visitorAddress(h({ 'x-ia-client-ip': '203.0.113.9', 'x-forwarded-for': '10.0.0.1' })),
    ).toBe('203.0.113.9');
  });

  it('falls back to the first forwarded hop, then x-real-ip', () => {
    expect(visitorAddress(h({ 'x-forwarded-for': ' 198.51.100.4 , 10.0.0.1' }))).toBe('198.51.100.4');
    expect(visitorAddress(h({ 'x-real-ip': '2001:db8::1' }))).toBe('2001:db8::1');
  });

  it('ignores anything that is not an address', () => {
    expect(visitorAddress(h({ 'x-ia-client-ip': 'me\r\nx: y', 'x-real-ip': '192.0.2.1' }))).toBe(
      '192.0.2.1',
    );
    expect(visitorAddress(h({ 'x-forwarded-for': 'unknown' }))).toBeUndefined();
    expect(visitorAddress(h({}))).toBeUndefined();
  });
});
