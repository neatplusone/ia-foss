import { describe, expect, it } from 'vitest';
import { linkAddress } from './DescriptionEditor';

describe('the address typed into the link box', () => {
  it('accepts web and mail addresses, adding the obvious beginning', () => {
    expect(linkAddress(' https://example.org/a?b=1#c ')).toBe('https://example.org/a?b=1#c');
    expect(linkAddress('http://example.org')).toBe('http://example.org');
    expect(linkAddress('example.org/page')).toBe('https://example.org/page');
    expect(linkAddress('localhost.example:8080/x')).toBe('https://localhost.example:8080/x');
    expect(linkAddress('mailto:someone@example.org')).toBe('mailto:someone@example.org');
    expect(linkAddress('someone@example.org')).toBe('mailto:someone@example.org');
  });
  it('refuses everything else', () => {
    for (const bad of ['', '  ', 'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', 'ftp://example.org/', '/details/x', '//example.org', 'not a link', 'https://', 'mailto:', 'mailto:nobody', 'https://exa mple.org']) {
      expect(linkAddress(bad), bad).toBeNull();
    }
  });
});
