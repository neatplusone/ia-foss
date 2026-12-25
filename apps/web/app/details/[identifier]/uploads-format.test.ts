import { describe, expect, it } from 'vitest';
import { formatArchived } from './uploads-format';

describe('formatArchived — archived date as YYYY-MM-DD (house format, not archive.org)', () => {
  it('slices a full ISO timestamp down to its date (no time component)', () => {
    expect(formatArchived('2024-11-28T13:45:09.000Z')).toBe('2024-11-28');
    expect(formatArchived('2024-11-28T00:00:00Z')).toBe('2024-11-28');
  });

  it('accepts a space-separated timestamp (IA publicdate shape)', () => {
    expect(formatArchived('2026-11-12 00:00:00')).toBe('2026-11-12');
  });

  it('accepts a bare date', () => {
    expect(formatArchived('1998-05-01')).toBe('1998-05-01');
  });

  it('parses a non-leading-ISO but valid timestamp to its UTC date', () => {
    expect(formatArchived('Thu, 28 Nov 2024 13:45:09 GMT')).toBe('2024-11-28');
  });

  it('returns "" for undefined / empty / unparseable input (caller omits the line)', () => {
    expect(formatArchived(undefined)).toBe('');
    expect(formatArchived('')).toBe('');
    expect(formatArchived('   ')).toBe('');
    expect(formatArchived('not a date')).toBe('');
    expect(formatArchived('garbage-99-99')).toBe('');
  });
})
