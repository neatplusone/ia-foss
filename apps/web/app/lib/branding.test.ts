import { describe, expect, it } from 'vitest';
import { parseDonateLinks, getBranding } from './branding';

describe('parseDonateLinks', () => {
  it('parses | and newline separated Label=URL entries', () => {
    expect(
      parseDonateLinks('Ko-fi=https://ko-fi.com/op | Liberapay=https://liberapay.com/op'),
    ).toEqual([
      { label: 'Ko-fi', url: 'https://ko-fi.com/op' },
      { label: 'Liberapay', url: 'https://liberapay.com/op' },
    ]);
    expect(parseDonateLinks('A=https://a.test\nB=http://b.test')).toEqual([
      { label: 'A', url: 'https://a.test' },
      { label: 'B', url: 'http://b.test' },
    ]);
  });

  it('keeps the first = so URLs with query strings survive', () => {
    expect(parseDonateLinks('Pay=https://x.test/d?a=1&b=2')).toEqual([
      { label: 'Pay', url: 'https://x.test/d?a=1&b=2' },
    ]);
  });

  it('rejects non-http(s) schemes (javascript:, data:, mailto:) and malformed entries', () => {
    expect(parseDonateLinks('X=javascript:alert(1)')).toEqual([]);
    expect(parseDonateLinks('X=data:text/html,evil')).toEqual([]);
    expect(parseDonateLinks('X=mailto:a@b.c')).toEqual([]);
    expect(parseDonateLinks('no-equals-sign')).toEqual([]);
    expect(parseDonateLinks('=https://x.test')).toEqual([]); // empty label
    expect(parseDonateLinks('Label=')).toEqual([]); // empty url
    expect(parseDonateLinks('Label=not a url')).toEqual([]);
  });

  it('is empty for undefined/blank', () => {
    expect(parseDonateLinks(undefined)).toEqual([]);
    expect(parseDonateLinks('')).toEqual([]);
  });
});

describe('getBranding', () => {
  it('falls back to IA-FOSS defaults when env is empty', () => {
    const b = getBranding({} as NodeJS.ProcessEnv);
    expect(b.siteName).toBe('IA FOSS');
    expect(b.donateLinks).toEqual([]);
    expect(b.logoUrl).toBeUndefined();
  });

  it('reads operator overrides from env', () => {
    const b = getBranding({
      NODE_ENV: 'test',
      IA_SITE_NAME: 'Example Archive',
      IA_SITE_LOGO_URL: 'https://x.test/logo.svg',
      IA_DONATE_LINKS: 'Ko-fi=https://ko-fi.com/op',
    } as NodeJS.ProcessEnv);
    expect(b.siteName).toBe('Example Archive');
    expect(b.logoUrl).toBe('https://x.test/logo.svg');
    expect(b.donateLinks).toEqual([{ label: 'Ko-fi', url: 'https://ko-fi.com/op' }]);
  });
});
